import { canPickDormantRoute, markRoutePin } from '../../core/codex-model-route.js';
import { bindSessionWorkingDir } from '../../core/session-working-dir.js';
import { sessionCliPathOverride } from '../../core/cli-selection-snapshot.js';
import { ONCALL_IMPROVEMENT_ACTION, ONCALL_IMPROVEMENT_PAIR_ACTION } from './oncall-improvement-card.js';
import { BOT_MEMORY_PROPOSAL_ACTION, buildBotMemoryProposalCard } from './bot-memory-card.js';
import { takeNamedPicker } from '../../services/codex-named-adopt.js';
import { approveBotMemoryProposal, BotMemoryError, getBotMemoryProposal, rejectBotMemoryProposal } from '../../services/bot-memory.js';
import { buildPlatformDashboardLoginUrl } from '../../core/dashboard-url.js';
import { resolveDashboardOrigin } from '../../core/workbench-link.js';
import { getOncallImprovementRuntime } from '../../services/oncall-improvement/runtime.js';
import { recentRepoChoices } from '../../core/recent-repo-choices.js';
import { answerDispatchTaskConsent, TASK_CONSENT_ACTION } from './dispatch-task-consent.js';
import { readDispatchReportBindingSecret } from '../../core/dispatch-report-binding.js';
import { modelPinText, retainPinEffort, type ModelPin } from '../../core/model-pin.js';
import { resolveSessionModelPinView } from '../../core/session-model.js';
import { sessionContractPrimary } from '../../core/session-contract-primary.js';
import { forkManualTurn } from '../../core/manual-turn-dispatch.js';
import { rememberHostedTurnSource } from '../../core/hosted-turn-provenance.js';
import { hostedIngressTurnSourceRef } from './transport/hosted-connection.js';
import { isCodexReasoningEffort } from '../../services/codex-reasoning-effort.js';
import { botAcceptsLaunchModel } from '../../core/launch-model-capability.js';
import { randomUUID } from 'node:crypto';
import { codexAdoptHistorySource } from '../../services/codex-adopt-history.js';
import { adoptResumeId, adoptResumeKey, supportsExactAdoptId } from '../../core/adopt-target.js';
import { applySharedCodexModel, hasSharedCodexEndpoint } from './shared-codex-models.js';
import { DEFAULT_MODEL_VALUE_PATTERN, MODEL_SLUG_PATTERN, sessionModelPickerData, buildSessionModelPickerCard, buildDefaultModelPickerCard, claudeSettingsPickerVersion, deliverSessionModelPicker, defaultModelPickerData, defaultModelSelectionKey, defaultPickerGeneration, readSessionStrictModels, authorizeSessionPinModel } from './session-model-picker.js';
import { TOPIC_START_ACTION, TOPIC_START_DEFAULT, topicStartCanChooseModel, topicStartInheritedModelLabel, topicStartModelTarget, topicStartRawInputSelectsModel } from './topic-start-card.js';
import { canSaveClaudeSessionSettings, claudeAdvisorControl, sessionUsesClaudeCode, setSessionClaudeAdvisor, supportsClaudeSessionSettings } from '../../core/worker-pool.js';
import { applyPendingClaudeAdvisor, forgetClaudeAdvisorApplyAttempt } from '../../core/claude-advisor-apply.js';
/**
 * Lark card action handler — processes button clicks and dropdown selections
 * from Feishu interactive cards.
 * Extracted from daemon.ts for modularity.
 */
import { sessionPromptInjection, CodexAppAdoptZeroInjectionError } from '../../core/prompt-injection.js';
import { plannedOpeningBackendType } from '../../core/opening-backend.js';
import { prepareHookEnvelopeForReplay } from '../../core/prompt-hook-replay.js';
import { normalizeCardActionData } from './card-action-data.js';
import { resolveCardOperatorUnionId } from './card-operator-identity.js';
export { resolveCardOperatorUnionId };
import { logCardActionDiagnostics } from './card-action-diagnostics.js';
import { existsSync } from 'node:fs';
import { basename as pathBasename, join, resolve as resolvePath } from 'node:path';
import { closeResidualClause, closeResidualIsLocal, describeCloseResidual } from '../../core/close-residual.js';
import { LEGACY_TMATES_RESIDUAL_REASON, legacyTMatesResidualClause, legacyTMatesResidualTaskIds } from '../../core/legacy-tmates.js';
import { deliverLegacyTMatesNoticeWithFallback, scheduleLegacyTMatesRetirementRetry } from '../../core/legacy-tmates-delivery.js';
import { previewCardPath, resolvePreviewAction } from '../../features/preview-card/store.js';
import { runPreviewHook } from '../../features/preview-card/lifecycle-hook.js';
import { config } from '../../config.js';
import { remoteReplyCardCanStop, replyCardKey, updateTurnReplyCard } from '../../core/turn-reply-card.js';
import { TurnReplyCardStore, replyCardIsTerminal } from '../../services/turn-reply-card.js';
import { effectiveBotDisplayName, getBot, getAllBots, getOwnerOpenId, getConfiguredOwnerOpenId, getStrictOwnerOpenId, loadBotConfigsCached, type BotConfig } from '../../bot-registry.js';
import { isBotEntryDisabled } from '../../core/bot-entry-disabled.js';
import { resolveAdoptDiscoveryEnv } from '../../core/session-env-resolve.js';
import { NEXT_STEP_CLICK_NOTICE, NEXT_STEP_ELEMENT_ID, NEXT_STEP_PROMPT_FIELD, submittedNextStepElement } from './next-step-card.js';
import { serializeCardWrite } from '../../core/card-element-writes.js';
import { holdNextStepSubmission } from '../../core/next-step-suggestion.js';
import { nextStepIo } from '../../core/next-step-io.js';
import { messageCardContent } from './message-card-content.js';
import { noteReplyCardTurnStarted } from '../../core/reply-card-turn-start.js';
import { observeAutoWorktreeOpeningReaction } from '../../core/turn-reaction-receipt.js';
import {
  advancePendingStreamingCardTurn,
  invalidateTurnStreamingCardPostSlot,
  restoreTurnStreamingCardPostSlotIfUnchanged,
  snapshotTurnStreamingCardPostSlot,
} from '../../core/streaming-card-post-slot.js';
import { resolveHiddenStreamingCardButtons, resolveStreamingCardCommandButtons, resolveStreamingCardFoldedLayout } from './streaming-card-buttons.js';
import { resolveSharedTopicRootId, resolveStreamingCardTitle } from '../../core/cli-auto-title.js';
import { writeSessionModelPin, recordTurnExplicitMention, updateOnlyLoopsEffort, updateOnlyLoopsRuntimeConfig } from '../../core/worker-pool.js';
import { failedTurnRewindInFlight } from '../../core/failed-turn-rewind.js';
import { messageMentionsBot } from './message-parser.js';
import { validateModelPin } from '../../core/model-pin.js';
import { canOperate, canTalk, canRunDaemonCommand, humanCanRunDaemonCommand, isKnownPeerBot } from './event-dispatcher.js';
import { isBotAdmin } from './grant-owner.js';
import { hasConfiguredGroupFreeTalk, resolveGroupChatPolicy } from '../../core/group-chat-policy.js';
import { readBotAdminUnions } from '../../services/bot-admin-unions-store.js';
import { handleBotRoundConfirmCardActionAsync, isBotRoundConfirmAction } from './bot-round-confirm-card.js';
import type { BotRoundReplayOutcome } from '../../services/bot-round-guard.js';
import {
  drainDeferredBotRoundInFlight,
  evaluateApprovedBotRoundReplayRow,
  isBotRoundHumanAuthorizedOnReceiver,
  recoverApprovedBotRoundHeldMessages,
  runOnlineBotRoundRecoveryPass,
  scheduleBotRoundOnlineRecovery,
} from './bot-round-recovery.js';
import type { CoHostedPeerPolicy } from '../../services/bot-round-guard.js';
import { CLI_RUNTIME_UPGRADE_ACTION, handleCliRuntimeUpgradeClick } from '../../core/cli-runtime-update.js';
import { handleTmuxUpgradeCardAction, isTmuxUpgradeAction } from '../../core/tmux-upgrade.js';
import { updateMessage, deleteMessage, replyMessage, sendMessage, sendUserMessage, sendEphemeralCard, deleteEphemeralCard, getMessageDetail, getChatModeStrict, getCachedChatModeStrict, isHumanOpenId, findChatUserMember, resolveCardKitId, replaceCardElement } from './client.js';
import { buildSessionCard, buildStreamingCard, buildTuiPromptCard, buildTuiPromptProcessingCard, buildGrantResultCard, buildGrantRequesterNoticeCard, getCliDisplayName, truncateContent, buildConfigCard, buildConfigQuotaCard, buildConfigTextCard, CONFIG_UNSET, buildRepoSelectCard, frozenIdleLabel, STREAMING_CARD_PATCH_VERSION } from './card-builder.js';
import type { GrantCardDelivery, GrantTargetEntry } from './card-builder.js';
import { normalizeGrantTargetIdentity, normalizeGrantTargetName, type GrantTargetIdentity } from './grant-target.js';
import { streamingCardSession } from '../../core/session-history-link.js';
import { codexServiceTierBadge } from '../../services/codex-service-tier.js';
import {
  findConfigField,
  applyConfigField,
  configBooleanOn,
  coerceConfigValue,
  getConfigCardData,
} from '../../services/bot-config-store.js';
import { updateBotGrantPrefs } from '../../services/grant-prefs-store.js';
import { MAX_GRANT_QUOTA } from '../../services/grant-policy.js';
import { writeTeamRoleFile, deleteTeamRoleFile } from '../../core/role-resolver.js';
import { addChatGrant, addGlobalGrant } from '../../services/grant-store.js';
import { declineSharedLoginConsent, grantSharedLoginConsent, sharedLoginConsented, sharedLoginDeclined } from '../../services/shared-login-consent.js';
import { requireMeegoConsentForPublishedIdentities } from '../../core/cli-identity.js';
import { noteSenderUnionId } from '../../core/platform-credential-source.js';
import { SHARED_LOGIN_CONSENT_ACTION, SHARED_LOGIN_CONSENT_CARD_TTL_MS, sharedLoginConsentResultCard } from './shared-login-consent-card.js';
import { meegoAuthorizationContinuation } from '../../core/meego-authorization-continuation.js';
import {
  checkNonce,
  claimPendingGrant,
  denyPending,
  updatePendingGrantLimits,
} from './grant-pending.js';
import { normalizeGrantDurationOption, normalizeGrantQuotaOption } from '../../services/grant-policy.js';
import { claimOverloadNonce, releaseOverloadNonce } from './overload-nonce.js';
import {
  buildOverloadAlertCard,
  buildOverloadExpiredCard,
  OVERLOAD_ACTION_CLEAN_STOPPED,
  OVERLOAD_ACTION_SUSPEND_IDLE,
  OVERLOAD_ACTION_RESTART_BROWSER,
  OVERLOAD_ACTION_NOOP,
  buildOverloadBrowserFailureCard,
  type OverloadCardState,
} from '../../core/host-overload-alert.js';
import { restartBrowser, resolveBrowserTargets } from '../../core/browser-restart.js';
import { readGlobalConfig } from '../../global-config.js';
import { handleSessionTagCardAction, SESSION_TAG_ACTIONS } from '../../services/session-tag.js';
import { listOnlineDaemons } from '../../utils/daemon-discovery.js';
import { fetchDaemonIpc } from '../../core/daemon-ipc-auth.js';
import { recordObservedBots, listObservedBots } from '../../services/observed-bots-store.js';
import type { V3GateCardHandlerDeps } from './v3-gate-card-handler.js';
import { SESSION_ROTATE_CANCEL_ACTION, SESSION_ROTATE_CONFIRM_ACTION, type createSessionRotation } from '../../core/session-rotate.js';
import { buildSessionRotateCard } from './session-rotate-card.js';
import type { V3BlockedCardHandlerDeps } from './v3-blocked-card-handler.js';
import type { V3LoopGrantCardHandlerDeps } from './v3-loop-grant-card-handler.js';
import type { V3RevisitGrantCardHandlerDeps } from './v3-revisit-grant-card-handler.js';
import type { V3RunSaveCardHandlerDeps } from './v3-run-save-card-handler.js';
import type { V3DistillationCardHandlerDeps } from './v3-distillation-card-handler.js';
import {
  findCardPrefixRoute,
  findV3CardRoute,
  sensitiveCardActionMeta,
} from './card-action-routes.js';
import { handleAskCardAction, isAskCardAction } from './ask-card.js';
import { readDropdownFormButton } from './ask-form-elements.js';
import {
  handleCompletionProposalAction,
  isCompletionProposalAction,
  type CompletionProposalCardHandlerDeps,
} from './completion-proposal-card.js';
import { createCliAdapterSync } from '../../adapters/cli/registry.js';
import { readClaudeReplaceCatalogue } from '../../adapters/cli/claude-model-catalog.js';
import { modelCatalogProbeContext } from '../../dashboard/model-catalog-request.js';
import { sessionCardSandboxMode } from '../../adapters/cli/sandbox-mode.js';
import { buildClosedSessionCard, buildClosedSessionCardAsync } from '../../core/closed-session-card.js';
import { cleanupSessionWorktree } from '../../core/session-worktree-cleanup.js';
import { CLEANUP_SESSION_WORKTREE_ACTION, handleSessionWorktreeCleanupAction } from './session-worktree-cleanup-card.js';
import { recordCreatedWorktree } from '../../services/botmux-worktree-store.js';
import { ttadkConfigModelChoices } from '../../setup/cli-selection.js';
import { logger } from '../../utils/logger.js';
import { handleBytedcliDailyCardAction } from './bytedcli-daily-card-handler.js';
import { buildRestartStatusCard, restartStatusCardNotifier } from '../../core/restart-status-card.js';
import * as sessionStore from '../../services/session-store.js';
import { applyIdleAutoCompactSetting, idleAutoCompactMinutes, isIdleAutoCompactEnabled } from '../../core/idle-auto-compact.js';
import { applyKimiCacheExpiryAutoCompact, isKimiCacheExpiryAutoCompactEnabled } from '../../core/kimi-cache-expiry.js';
import { cancelDeploymentContinuation } from '../../services/deployment-continuation.js';
import { deploymentContinuationAuthority } from '../../core/deployment-continuation-authority.js';
import { retryCooldownRemaining, markRetryAttempt } from '../../services/failed-turn-retry.js';
import { holdPurgeClickRollback } from '../../services/image-purge-recovery.js';
import { buildTurnContinuePrompt } from '../../services/turn-failure-notice.js';
import { AutoWorktreeFailClosedError } from '../../services/default-worktree.js';
import { attachedWorktreePaths, scrubWorktreeCardForAudience, scrubWorktreeNoticeText, worktreeNoticeRedacted } from '../../services/worktree-notice-privacy.js';
import { loadFrozenCards, saveFrozenCards } from '../../services/frozen-card-store.js';
import { resumeSuccessMessage } from '../../core/resume-result-message.js';
import { cliSupportsCompactAction, cliSupportsSessionModelAction, modelPickUsesManagedRestart } from '../../core/passthrough-commands.js';
import { coordinationModeIsPrimary } from '../../services/durable-coordination-runtime.js';
import { buildFailedPromptEditCard, failedPromptCanRetry, FAILED_PROMPT_FIELD, FAILED_IMAGE_FIELD, MAX_FAILED_PROMPT_CHARS } from './failed-prompt-card.js';
import { editFailedPrompt } from '../../services/failed-prompt-edit.js';
import { REPLY_CARD_MENU_ACTION } from './reply-card-actions.js';
import { stopWaitsForStart } from '../../core/starting-worker-controls.js';
import { sessionReasoningControl, updateCodexAppEffort, updateCodexCliEffort, topicReasoningControl, setTopicReasoningEffort, isSessionRestartInFlight, isSessionEffortChangeInFlight, setSessionReasoningEffort, sessionSupportsIdleAutoCompact, sessionSupportsKimiCacheExpiryAutoCompact, sendKimiCacheExpiryAutoCompactSetting, forkWorker, killWorker, suspendWorker, sendWorkerInput, sendWorkerSessionInput, stopActiveWorkerTurn, interruptCodexAppTurn, codexAppStopCardTarget, closeSession as closeWorkerPoolSession, teardownAuthoritativePersistentBackingBeforeClose, scheduleCardPatch, parkStreamCard, clearUsageLimitState, cardUsageLimit, cachedStreamingCardStatus, cachedStreamCardLabel, writableTerminalLinkFor, workerHasInitialized, sessionSupportsWebTerminal, readableTerminalUrlFor, liveReadableTerminalUrlFor, resolvePrivateCardAudience, deliverWriteLinkCard, deliverEphemeralOrReply, CARD_POSTING_SENTINEL, requestSessionRestart, isSessionTransferring, getDaemonStreamingCardUsageSnapshot, withActiveSessionKeyLock, freezeSessionSandboxDecision, sessionAcceptsDirectCommand, buildStreamingCardJson, streamingCardCommandButtonsFor, liveSessionAtTurnBoundary, substituteCardControlFor, streamCardLabel, dshRuntimeForSession, isEffectiveCodexRpcInputForRestart, latestModelForRespawn, type WorkerSessionReplyOptions, postFreshStreamingCard, displayableStreamingCardImageKey, canExpectFreshStreamingScreenshot, restoreStreamingCardIdentityFromProof, streamingCardPresentationImageKey, resumeProbeEnvForSession } from '../../core/worker-pool.js';
import { reconcileResumedStreamingCard } from '../../core/resume-streaming-card.js';
import {
  authorizePersonalSubstituteOwnerDmCardAction,
  PERSONAL_SUBSTITUTE_OWNER_DM_ACTION_MARKER,
} from '../../core/personal-substitute-owner-dm-card.js';
import { cancelQuotaFallbackChainSwitch } from '../../core/quota-fallback-switch-cancel.js';
import {
  commitPendingOpeningCancellation,
  consumePreAdmissionCardStop,
  hasBufferedPendingOpening,
  hasPendingQueuedActivationTail,
  isPendingOpeningCancelled,
  isPendingOpeningStopEligible,
  markPendingOpeningStopBeforeAdmission,
  pendingOpeningTurnId,
  persistedCancelledCardTurnId,
  settleCancelledPendingOpeningInCommit,
  shouldSettleCancelledOpeningInCommit,
  transferPendingOpeningStopReceipt,
} from '../../core/pending-opening-stop.js';
import { isRemoteCliId } from '../../core/remote-cli-ids.js';
import { cancelQueuedCardCommand, deliverCardCommand, queueCardCommand } from '../../core/card-command-queue.js';
import { getSessionWorkingDir, buildNewTopicCliInput, getAvailableBots, persistStreamCardState, resumeSession, rememberLastCliInput, ensureSessionWhiteboard } from '../../core/session-manager.js';
import { buildPendingRawFollowUp, claimInitialUserTurn, markInitialUserTurnPending, releaseInitialUserTurn } from '../../core/initial-user-turn.js';
import { publishAttentionPatch, publishClosedSessionPatch, announcePendingRepoSession } from '../../core/session-activity.js';
import { fallbackTurnId, rehomeReplyTargetState, inheritTurnReplyRouting, voiceSummarySourceTurnId } from '../../core/reply-target.js';
import { sendWorkerIpc } from '../../core/worker-ipc.js';
import { stuckPageOptionAt, type StuckPageOption } from '../../core/stuck-page-catalog.js';
import { decideStuckKeyClick } from '../../core/stuck-warning-card.js';
import { validateWorkingDir } from '../../core/working-dir.js';
import type { DaemonToWorker, DisplayMode, TermActionKey } from '../../types.js';
import { activeSessionKey, sessionKey, sessionAnchorId, runtimeSessionAnchorId, frozenDisplayMode, markRepoCardConsumed, isActiveRepoCard, larkTransportEnabled } from '../../core/types.js';
import type { DaemonSession } from '../../core/types.js';
import { readPrincipalLaneTurnBinding } from '../../core/principal-lane-turn.js';
import { buildTerminalUrl, platformTerminalReadEntryActive } from '../../core/terminal-url.js';
import { ownerDmCardTerminalUrlFor, personalOwnerDmSsoTerminalUrl } from '../../core/owner-dm-terminal-url.js';
import { nativeSessionWebLink } from '../../core/native-session-web.js';
import { sendableCardLink } from './local-address-context.js';
import type { ProjectInfo } from '../../services/project-scanner.js';
import { createRepoWorktree, isValidBranchName, readWorktreeCurrentBranch, removeRepoWorktree, restoreDeletedWorktree, dirSuffixForBranch, pushWorktreeBranch, worktreeTargetPath } from '../../services/git-worktree.js';
import { repinSessionWorkingDir } from '../../core/session-cwd.js';
import { answerRestartWithoutWorkingDir, missingStartDir, reclaimUnstartedOpening, recoveryCardForm, workingDirRecoveryPending } from '../../core/working-dir-recovery.js';
import { withCodexAppContext } from '../../utils/codex-app-context.js';
import { configWriteFailureText, createSlashGroup, handleCommand, resolveBotDisabledPassthroughCommands, slashGroupReceiptText } from '../../core/command-handler.js';
import {
  GROUP_CREATE_DIR_ACTION,
  GROUP_CREATE_MODE_ACTION,
  GROUP_CREATE_SUBMIT_ACTION,
  buildGroupCreatedCard,
  claimGroupCreateForm,
  getGroupCreateForm,
  releaseGroupCreateForm,
  selectGroupCreateDir,
  selectGroupCreateMode,
} from '../../core/group-create-card.js';
import {
  DISMISS_CLEANUP_WT_ACTION,
  DISMISS_CONFIRM_ACTION,
  buildDismissSubmittedCard,
  buildWorktreeCleanupResultCard,
  buildWorktreeCleanupRunningCard,
} from './dismiss-card.js';
import { runWorktreeCleanupJob, scrubWorktreeCleanupError } from '../../core/worktree-cleanup-run.js';
import { isRemoteBackendSession, resolvePairedSpawnBackendType } from '../../core/persistent-backend.js';
import { sessionConfiguredRuntimeDisplayName } from '../../core/cli-runtime-display.js';
import { worktreeSlugFromContextAI } from '../../services/worktree-slug-ai.js';
import { openCodexAppDetails } from './cot-message.js';
import { t, localeForBot, isLocale, type Locale } from '../../i18n/index.js';
import { agentManagedNoteSuffix } from '../../services/agent-managed-config-note.js';
import { SCHEDULE_IDENTITY_ACTION_PREFIX } from './schedule-identity-claim-card.js';
import {
  isLocalCliOpenCapable,
  isLocalCliOpenConfigured,
  isLocalCliOpenReady,
  localCliOpenMode,
  openLocalCliInIterm,
  preflightLocalCliOpen,
} from '../../services/local-cli-opener.js';
import { hasNonActivationSessionMutationOwnership, hasProtectedSessionMutationOwnership, restartBlockedMessage, sessionMutationBlockedMessage } from '../../core/session-mutation-guard.js';
import { persistPendingRepoCardMessageId, recordCancelledPreparationTurn } from '../../core/pending-repo-journal.js';
import { runDetachedBotTurnAdmission, SESSION_CLOSE_ADMISSION_TIMEOUT_MS, withBotTurnMutation, tryWithBotTurnMutation } from '../../core/bot-turn-mutation-gate.js';
import { sessionCloseBusyNow } from '../../core/session-close-busy-runtime.js';
import { closeBusyAlreadyConfirmed } from '../../core/session-close-busy.js';
import { busyCloseRefreshToast } from './close-busy-confirm.js';
import { setSubstituteEnabledForChat } from '../../services/substitute-chat-toggle-store.js';
import { resolveEffectiveSubstituteMode } from '../../core/personal-substitute-runtime.js';
import { blocksAdoptRestart, cardAdoptMode, isSharedAdoptSession } from '../../core/shared-adopt.js';
import { cancelQueuedWorkerTurn } from '../../core/worker-pool.js';
import { codexAppFollowUpModeState } from '../../core/trusted-session-controller.js';
import { GUEST_APPROVAL_ACTION } from './guest-approval-card.js';

// ─── Types ────────────────────────────────────────────────────────────────

export interface CardHandlerDeps {
  activeSessions: Map<string, DaemonSession>;
  sessionReply: (rootId: string, content: string, msgType?: string, larkAppId?: string, turnId?: string, opts?: WorkerSessionReplyOptions) => Promise<string>;
  lastRepoScan: Map<string, ProjectInfo[]>;
  /** v3 humanGate 审批卡点击处理（driveRun 由 daemon 接的 v3 gate runner 提供）. */
  v3GateDeps?: V3GateCardHandlerDeps;
  /** v3 blocked 重试卡点击处理（同一个 runner 的 driveRun）. */
  v3BlockedDeps?: V3BlockedCardHandlerDeps;
  /** v3 loop 追加一轮卡点击处理（同一个 runner 的 driveRun）. */
  v3LoopGrantDeps?: V3LoopGrantCardHandlerDeps;
  /** v3 回溯预算准许卡点击处理（同一个 runner 的 driveRun）. */
  v3RevisitGrantDeps?: V3RevisitGrantCardHandlerDeps;
  /** v3 运行中「流程修改确认」卡的同意 / 拒绝（只有发起人能点）。 */
  v3RevisionDeps?: import('./v3-revision-card-handler.js').V3RevisionCardHandlerDeps;
  /** v3 成功终态卡的「保存复用」动作。 */
  v3RunSaveDeps?: V3RunSaveCardHandlerDeps;
  /** v3 参数蒸馏提案的接受/拒绝动作。 */
  v3DistillationDeps?: V3DistillationCardHandlerDeps;
  /** 标准完成卡里的 requester-only 非阻塞后续提案。 */
  completionProposalDeps?: CompletionProposalCardHandlerDeps;
  /** VC meeting invite/consumer card actions. Implemented in daemon to
   *  keep meeting sessions, tombstones, and listener-group state single-owned. */
  vcMeetingCardAction?: (data: CardActionData, larkAppId: string) => Promise<any>;
  /** Codex 完成通知卡动作。事件存储、App 打开和会话接管由 daemon 单点持有。 */
  codexNotifierCardAction?: (data: CardActionData, larkAppId: string) => Promise<any>;
  /** 定时任务身份认领卡的「认领 / 改为我认领 / 重新执行」。authority 记录与调度器由
   *  daemon 单点持有；操作人身份与 canOperate 在 core/schedule-identity-claim 里校验。 */
  scheduleIdentityClaimCardAction?: (data: CardActionData, larkAppId: string) => Promise<any>;
  /** 「在本话题换新会话」确认卡：只记录点击结果并推进关闭，不唤醒会话。 */
  sessionRotation?: Pick<ReturnType<typeof createSessionRotation>, 'click' | 'advance'>;
  /** Provider-neutral external actor authorization cards. */
  externalAuthorizationCardAction?: (data: CardActionData, larkAppId: string) => Promise<any>;
  secretaryReviewAction?: (data: CardActionData, larkAppId: string) => Promise<any>;
  /** Owner's answer to a guest's tool call (core/guest-guard); checks the operator itself. */
  guestApprovalAction?: (data: CardActionData, larkAppId: string) => unknown;
  /** 授权成功后重放之前被拦截的消息，让用户无需再 @ 一遍。 */
  replayGrantedMessage?: (data: any, larkAppId: string) => void;
  /** Durable/awaitable bot-round held message replay (primary enqueues into Durable Inbox; standalone awaits processMessageEvent and returns explicit admission outcome). */
  resumeBotRoundMessage?: (
    data: any,
    input: { larkAppId: string; messageId: string },
  ) => Promise<BotRoundReplayOutcome | void>;
  /** Returns true when `larkAppId` owns a live in-process message dispatcher (for local vs IPC peer replay). */
  canReplayLocally?: (larkAppId: string) => boolean;
  /** 把 passthrough 命令（如 /compact）透传到仍存活的会话。由 daemon 接线到
   *  deliverPassthroughToExistingSession（raw_input 透传，含完整 turn 绑定/卡片冻结/
   *  turn-starting 逻辑）。未接线时 compact_session 走 unsupported toast 兜底。 */
  deliverPassthroughCommand?: (
    ds: DaemonSession,
    cmd: string,
    opts: {
      anchor: string;
      senderOpenId?: string;
      senderIsBot: boolean;
      messageId: string;
      replyRootId?: string;
      turnId?: string;
      /** The turn was started by the authenticated 「压缩」 card button; the
       *  worker may settle its compact round even though the minted id is
       *  `compact-<uuid>`, not a Lark message id. */
      compactCardAction?: true;
      onDelivered?: () => void;
    },
  ) => boolean | void;
  /** Signed single-use button. The handler admits the clicker and returns a
   *  continuation that starts the turn after the card callback is acked. */
  cardClickTurn?: (input: {
    larkAppId: string;
    operatorOpenId?: string;
    operatorUnionId?: string;
    payload?: string;
    sig?: string;
    editedPrompt?: unknown;
    /** Feishu-stamped chat where the card was clicked; binding check for
     *  signed「下一步」continuation tokens. */
    callbackChatId?: string;
  }) => Promise<{ ok: true; chatId: string; sessionId?: string; anchorId?: string; prompt?: string; run: () => Promise<unknown> } | { ok: false; reason: string }>;
}

/**
 * Normalized Lark card action data (see normalizeCardActionData).
 *
 * Exported so module-specific dashboard handlers can share the callback type
 * without redeclaring it.
 *
 * Trust model:
 *   - `operator.open_id` and `operator.union_id` are Lark-verified payload
 *     fields. Treat them as the only legitimate source of caller identity.
 *   - `action.value` is round-tripped from the card schema and IS NOT
 *     verified by Lark. NEVER read identity fields (`union_id`, `open_id`,
 *     `user_id`, …) from `action.value`.
 */
export interface CardActionData {
  event_id?: string;
  uuid?: string;
  header?: { event_id?: string };
  event?: { event_id?: string };
  operator?: {
    open_id?: string;
    /** Trusted callback identity; user_id requires contact:user.employee_id:readonly. */
    user_id?: string;
    tenant_key?: string;
    /** Lark-verified union_id, present on card v2 callbacks where the tenant
     *  enables `with_union_id`. Absent when Lark doesn't carry it; callers
     *  fall back to `resolveUserUnionId` via `resolveCardOperatorUnionId`. */
    union_id?: string;
    [key: string]: unknown;
  };
  action?: {
    name?: string;
    tag?: string;
    value?: Record<string, string>;
    option?: unknown;
    options?: unknown;
    input_value?: unknown;
    form_value?: Record<string, unknown>;  // V2 form input values
  };
  context?: { open_message_id?: string; open_chat_id?: string; [key: string]: unknown };
  open_message_id?: string;
  /** Flat `card.action.trigger` envelopes may carry the message id only here
   *  (the dispatcher's `cardActionMessageId` falls back to this third tier). */
  message_id?: string;
}

export type { CardOperatorIdentity, ResolveCardOperatorUnionIdDeps } from './card-operator-identity.js';

// ─── Helpers ──────────────────────────────────────────────────────────────

function tag(ds: DaemonSession): string {
  return ds.session.sessionId.substring(0, 8);
}

/**
 * Press one stuck-card key: claim the card (a second click while the first is
 * in flight is dropped), forward the key with the warning's nonce / CLI
 * lifetime / page type taken from the daemon session (never from the card),
 * and show "processing" until the worker answers with tui_keys_delivered,
 * stuck_warning_expired or tui_prompt_submit_failed. Callers have already
 * mapped (page type, button index) to `option` and checked who clicked.
 */
async function pressStuckWarningKey(
  ds: DaemonSession,
  option: StuckPageOption,
  cardMessageId: string | undefined,
): Promise<any> {
  if (!ds.worker) return undefined;
  if (ds.stuckWarningProcessing) {
    logger.info(`[${tag(ds)}] Duplicate stuck-warning card click — dropped (processing already in flight)`);
    return undefined;
  }
  ds.stuckWarningProcessing = true;
  // Only Enter re-arms the detector (it advances from the hook list to a
  // per-hook review page); t/Esc resolve or leave the page.
  const rearmStuckDetector = option.key === 'Enter';
  const stuckNonce = ds.stuckWarningNonce;
  const locDs = localeForBot(ds.larkAppId);
  const processingText = t('card.stuck.processing', undefined, locDs);
  try {
    await sendWorkerIpc(ds.worker, {
      type: 'tui_keys',
      keys: [option.key],
      isFinal: true,
      rearmStuckDetector,
      stuckNonce,
      stuckCliLifetime: ds.stuckWarningCliLifetime,
      stuckPageType: ds.stuckWarningPageType,
      selectedText: processingText,
    } as DaemonToWorker);
  } catch (err) {
    ds.stuckWarningProcessing = false;
    logger.warn(`[${tag(ds)}] TUI key IPC delivery failed: ${err instanceof Error ? err.message : String(err)}`);
    return {
      toast: {
        type: 'warning',
        content: t('card.action.tui_ipc_failed', undefined, locDs),
      },
    };
  }
  logger.info(`[${tag(ds)}] Stuck-warning key: [${option.key}] rearmStuck=${rearmStuckDetector} stuckNonce=${stuckNonce ?? 'none'}`);
  // Do NOT clear authority or render success here: the worker may still
  // refuse the key (screen changed). The card resolves on the worker's ACK.
  const processingCard = buildTuiPromptProcessingCard(processingText, locDs);
  if (cardMessageId) {
    updateMessage(ds.larkAppId, cardMessageId, processingCard).catch(err =>
      logger.debug(`[${tag(ds)}] Failed to set stuck-warning card to processing: ${err}`),
    );
  }
  publishAttentionPatch(ds);
  try { return JSON.parse(processingCard); } catch { return undefined; }
}

const LEGACY_SELF_HEAL_ACTIONS = new Set(['toggle_display', 'toggle_stream', 'refresh_screenshot']);

// 🔊 语音总结 once-only guard: card message ids that already triggered a voice
// summary. Keyed by the clicked card's message id so any number of users
// clicking the same reply only ever generates ONE voice bubble (防刷屏).
// In-memory (per daemon lifetime) — a restart resets it, which at worst allows
// one re-trigger on an old card; acceptable. Capped to avoid unbounded growth.
const voicedCardIds = new Set<string>();
const legacyStreamingCardMigrationIds = new Set<string>();
const LEGACY_STREAMING_CARD_MIGRATION_LIMIT = 2_000;

function claimLegacyStreamingCardMigration(messageId: string): boolean {
  if (legacyStreamingCardMigrationIds.has(messageId)) return false;
  if (legacyStreamingCardMigrationIds.size >= LEGACY_STREAMING_CARD_MIGRATION_LIMIT) {
    const oldest = legacyStreamingCardMigrationIds.values().next().value;
    if (oldest) legacyStreamingCardMigrationIds.delete(oldest);
  }
  legacyStreamingCardMigrationIds.add(messageId);
  return true;
}

// Instruction injected into the session when the voice button is clicked. The
// model (which still has its just-sent reply in context) condenses it into
// spoken prose and emits it via `botmux send --voice`. Kept terse and explicit
// so the model produces ONE voice bubble and no stray text card. Resolved per
// the bot's locale so an English-mode bot gets the English instruction.
function voiceSummaryInstruction(locale?: Locale): string {
  return t('card.voice.summary_instruction', undefined, locale);
}

function isLiveWorkerIdleOrLimited(ds: DaemonSession): boolean {
  if (!ds.worker || ds.worker.killed) return true;
  return ds.lastScreenStatus === 'idle' || ds.lastScreenStatus === 'limited';
}

/** Snapshot of the turn state a purge click overwrites. Restoring it is only
 *  sound while the rejected continuation is still the session's latest input. */
function captureTurnStateBeforePurgeClick(ds: DaemonSession): () => void {
  const live = {
    suppressRecoveryCard: ds.suppressRecoveryCard,
    lastUserPrompt: ds.lastUserPrompt,
    lastCliInput: ds.lastCliInput,
    lastHookEnvelope: ds.lastHookEnvelope,
    lastCliInputTurnId: ds.lastCliInputTurnId,
    lastCodexAppInput: ds.lastCodexAppInput,
    currentTurnTitle: ds.currentTurnTitle,
    currentImageKey: ds.currentImageKey,
  };
  const persisted = {
    lastUserPrompt: ds.session.lastUserPrompt,
    lastCliInput: ds.session.lastCliInput,
    lastHookEnvelope: ds.session.lastHookEnvelope,
    lastCliInputTurnId: ds.session.lastCliInputTurnId,
    lastCodexAppInput: ds.session.lastCodexAppInput,
  };
  const {
    lastScreenStatus, streamCardPending, streamCardPendingTurnId, streamCardPendingConfigSuppressed,
  } = ds;
  const savedTurnSlot = snapshotTurnStreamingCardPostSlot(ds);
  const expectedClickGeneration = (ds.streamCardTurnGeneration ?? 0) + 1;
  return () => {
    Object.assign(ds, live);
    Object.assign(ds.session, persisted);
    // Worker screen updates own these after the click; only undo the click's marks
    // while no newer turn has superseded this speculative purge click.
    if (ds.lastScreenStatus === 'working') ds.lastScreenStatus = lastScreenStatus;
    if (ds.streamCardPending && (ds.streamCardTurnGeneration ?? 0) === expectedClickGeneration) {
      ds.streamCardPending = streamCardPending;
      ds.streamCardPendingTurnId = streamCardPendingTurnId;
      ds.streamCardPendingConfigSuppressed = streamCardPendingConfigSuppressed;
      invalidateTurnStreamingCardPostSlot(ds);
      if (streamCardPending) {
        restoreTurnStreamingCardPostSlotIfUnchanged(ds, savedTurnSlot);
      }
    }
  };
}

function isStreamingCardParkedOrPending(ds: DaemonSession): boolean {
  return Boolean(
    ds.streamCardPending
    || (ds.streamCardNonce && ds.parkedStreamCardNonce === ds.streamCardNonce),
  );
}

function isLegacySelfHealAction(actionType?: string): boolean {
  return !!actionType && LEGACY_SELF_HEAL_ACTIONS.has(actionType);
}

function getSessionByActionValue(
  activeSessions: Map<string, DaemonSession>,
  rootId: string | undefined,
  larkAppId: string | undefined,
  sessionId: string | undefined,
  actionType: string | undefined,
): DaemonSession | undefined {
  const primary = rootId && larkAppId ? activeSessions.get(sessionKey(rootId, larkAppId)) : undefined;
  if (primary && (!sessionId || primary.session.sessionId === sessionId)) return primary;

  if (sessionId) {
    for (const ds of activeSessions.values()) {
      if (ds.larkAppId === larkAppId && ds.session.sessionId === sessionId) return ds;
    }
  }

  // Legacy visible cards may carry a stale/closed session_id.  Only redirect
  // self-healing display actions to the current root session; sensitive actions
  // (close/restart/disconnect/get_write_link/term_action/...) must not operate
  // on a different current session just because an old card shared the root.
  if (primary && isLegacySelfHealAction(actionType)) return primary;
  return undefined;
}

/** Resolve a stateless card's source Session without guessing across privilege
 * lanes. New cards carry source_session_id; old cards remain compatible only
 * when no personal lane shares their visible root. */
function getSessionByCardSourceIdentity(
  activeSessions: Map<string, DaemonSession>,
  rootId: string,
  larkAppId: string,
  sourceSessionId: string | undefined,
  actionType: string,
): DaemonSession | undefined {
  if (!sourceSessionId && [...activeSessions.values()].some(candidate =>
    candidate.larkAppId === larkAppId
    && sessionAnchorId(candidate) === rootId
    && !!candidate.session.personalSubstituteSessionLane)) return undefined;
  const ds = getSessionByActionValue(activeSessions, rootId, larkAppId, sourceSessionId, actionType);
  if (!ds || (sourceSessionId !== undefined && sessionAnchorId(ds) !== rootId)) return undefined;
  return ds;
}

const REPO_PICKER_VALUE_ACTIONS = new Set([
  'skip_repo',
  'repo_rebuild_worktree',
  'repo_manual_submit',
  'worktree_toggle_mode',
  'repo_worktree_submit',
]);

/** Repo cards predate lane-separated sessions and carry only their visible
 * root. Their exact message id is already the mutation capability, so use it to
 * disambiguate lanes without putting an internal routing anchor on the card.
 * `null` means ambiguous distinct owners and must fail closed. */
function exactRepoPickerSession(
  activeSessions: Map<string, DaemonSession>,
  rootId: string | undefined,
  larkAppId: string | undefined,
  cardMessageId: string | undefined,
): DaemonSession | null | undefined {
  if (!rootId || !larkAppId || !cardMessageId) return undefined;
  const matches = new Map<string, DaemonSession>();
  for (const ds of activeSessions.values()) {
    if (ds.larkAppId !== larkAppId || sessionAnchorId(ds) !== rootId
        || ds.repoCardMessageId !== cardMessageId) continue;
    matches.set(ds.session.sessionId, ds);
  }
  if (matches.size > 1) return null;
  return matches.values().next().value;
}

export interface PrincipalLaneCardAuthorityDeps {
  readTrustedProvenance: typeof sessionStore.readTrustedMessageProvenance;
}

/** Normal cards still display at the real chat/root, so their message id is
 * the immutable bridge back to lane/turn/generation authority.  Legacy
 * sessions remain byte-for-byte unaffected. */
export function validatePrincipalLaneCardActionAuthority(
  ds: DaemonSession,
  cardMessageId: string | undefined,
  activeSessions: Map<string, DaemonSession>,
  deps?: PrincipalLaneCardAuthorityDeps,
): boolean {
  const lane = ds.session.principalLane;
  if (!lane) return true;
  if (!cardMessageId || activeSessions.get(activeSessionKey(ds)) !== ds) return false;
  const provenance = (deps?.readTrustedProvenance ?? sessionStore.readTrustedMessageProvenance)(
    cardMessageId,
    lane.sourceSessionId,
  );
  if (!provenance
      || provenance.direction !== 'outbound'
      || provenance.larkAppId !== ds.larkAppId
      || provenance.chatId !== ds.chatId
      || provenance.laneId !== lane.laneId
      || provenance.sessionId !== ds.session.sessionId
      || provenance.principalKey !== lane.principalKey
      || provenance.workerGeneration !== ds.workerGeneration
      || provenance.workerGeneration !== ds.session.workerGeneration
      || provenance.turnId !== ds.currentTurnId) return false;
  const binding = readPrincipalLaneTurnBinding(ds, provenance.turnId);
  return !!binding
    && binding.laneId === provenance.laneId
    && binding.sessionId === provenance.sessionId
    && binding.principalKey === provenance.principalKey
    && binding.workerGeneration === provenance.workerGeneration;
}

function sessionCliId(ds: DaemonSession) {
  return ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
}


/** A session's configured distribution name is frozen with its launch config.
 * Never borrow today's bot runtime for an already-frozen legacy/official
 * session: a hot switch must not relabel old cards or action feedback. */
function sessionRuntimeDisplayName(ds: DaemonSession): string | undefined {
  return sessionConfiguredRuntimeDisplayName(
    ds.session,
    getBot(ds.larkAppId).config.cliRuntime,
  );
}

function sessionCliDisplayName(ds: DaemonSession): string {
  return sessionRuntimeDisplayName(ds) ?? getCliDisplayName(sessionCliId(ds));
}

/** Worktree selection always creates or starts a fresh session. Decide whether
 * that next session will use Riff from the live bot pairing after applying the
 * same invalid-pair reconciliation as forkWorker, rather than from the old
 * session stamp or the raw backendType alone. */
function nextSessionUsesRiffBackend(ds: DaemonSession): boolean {
  const botCfg = getBot(ds.larkAppId).config;
  const pendingSession = ds.pendingRepo === true;
  return resolvePairedSpawnBackendType(
    pendingSession ? sessionCliId(ds) : botCfg.cliId,
    pendingSession ? ds.session.backendType : undefined,
    botCfg.backendType,
    config.daemon.backendType,
  ) === 'riff';
}

function validateCardCliBinding(ds: DaemonSession, value?: Record<string, string>): boolean {
  const expected = value?.cli_id;
  if (!expected) return true;
  const actual = sessionCliId(ds);
  if (actual === expected) return true;

  // Backward-compat migration path: some already-visible Worker(CoCo) cards
  // were rendered with cli_id=claude-code before the binding fix.  Let only
  // display self-healing actions through so the handler can PATCH the clicked
  // card into the current session/CLI.  Never allow stale mismatched cards to
  // trigger sensitive/session-mutating actions.
  if (expected === 'claude-code' && actual !== 'claude-code' && isLegacySelfHealAction(value?.action)) {
    logger.warn(
      `[${tag(ds)}] Accepting legacy mismatched CLI card for self-heal: ` +
      `action=${value?.action ?? '?'} expected=${expected} actual=${actual}`,
    );
    return true;
  }

  logger.warn(
    `[${tag(ds)}] Ignoring card action from mismatched CLI card: ` +
    `action=${value?.action ?? '?'} expected=${expected} actual=${actual}`,
  );
  return false;
}

function stringListFromLarkMultiSelect(raw: unknown): string[] {
  const tokens = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    result.push(token);
  }
  return result;
}

function multiWorktreeParentPath(repoPaths: string[], name: string): string {
  const first = repoPaths[0];
  const dirName = dirSuffixForBranch(name);
  return first ? worktreeTargetPath(first, dirName) : join(process.cwd(), dirName);
}

function worktreeChildNameForRepo(repoPath: string, projects: ProjectInfo[] | undefined): string {
  return projects?.find(p => p.path === repoPath)?.name ?? pathBasename(repoPath);
}

function duplicateMultiWorktreeChildNames(repoPaths: string[], projects: ProjectInfo[] | undefined): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const repoPath of repoPaths) {
    const childName = worktreeChildNameForRepo(repoPath, projects);
    if (seen.has(childName)) dupes.add(childName);
    else seen.add(childName);
  }
  return [...dupes];
}

/** 解析授权卡目标。新卡的 human/bot 是入站时已确认的事实，直接沿用；没有字段的旧卡
 *  依次用通讯录、群成员、observed/cross-ref 补全。41050/接口失败一律是 unknown，不等于 bot。 */
async function resolveGrantCardTargets(
  larkAppId: string,
  chatId: string,
  targets: string[],
  names: string[],
  rawIdentities: unknown,
  allowGroupLookup: boolean,
): Promise<GrantTargetEntry[]> {
  const identityHints = Array.isArray(rawIdentities) ? rawIdentities : [];
  let observed: ReturnType<typeof listObservedBots> = [];
  try {
    observed = listObservedBots(config.session.dataDir, larkAppId, chatId);
  } catch { /* best-effort display/identity resolution */ }

  return Promise.all(targets.map(async (openId, index): Promise<GrantTargetEntry> => {
    const hint = normalizeGrantTargetIdentity(identityHints[index]);
    let name = normalizeGrantTargetName(names[index], openId);
    const observedEntry = observed.find(bot => bot.openId === openId);
    if (hint !== 'unknown') {
      if (hint === 'bot') name ??= normalizeGrantTargetName(observedEntry?.name, openId);
      return { openId, ...(name ? { name } : {}), identity: hint };
    }

    let identity: GrantTargetIdentity = 'unknown';
    if (await isHumanOpenId(larkAppId, openId).catch(() => false)) identity = 'human';
    // 通讯录 41050 后走 /members：命中既给出真实 name，也证明是真人；真人证据优先于花名册。
    if (identity === 'unknown' && allowGroupLookup) {
      const member = await findChatUserMember(larkAppId, chatId, openId).catch(() => null);
      if (member) {
        identity = 'human';
        name ??= normalizeGrantTargetName(member.name, openId);
      }
    }
    if (identity === 'unknown' && observedEntry) {
      identity = 'bot';
      name ??= normalizeGrantTargetName(observedEntry.name, openId);
    }
    if (identity === 'unknown') {
      try {
        if (isKnownPeerBot(config.session.dataDir, larkAppId, openId)) identity = 'bot';
      } catch { /* unknown remains unknown */ }
    }
    return { openId, ...(name ? { name } : {}), identity };
  }));
}

/** 转投私聊的申请卡被拒后，回原会话告知申请人（fire-and-forget，不阻塞 callback）。
 *  群里确知 bot 的申请人只写名字不 @；真人或无名 unknown 的渲染兜底统一由 card-builder 决定。 */
function notifyGrantRequesterInOrigin(
  larkAppId: string,
  chatId: string,
  outcome: 'deny',
  delivery: GrantCardDelivery,
  targets: string[],
  names: string[],
  identities: unknown,
  loc?: Locale,
): void {
  void (async () => {
    const entries = await resolveGrantCardTargets(larkAppId, chatId, targets, names, identities, delivery === 'dm_group');
    await sendMessage(larkAppId, chatId, buildGrantRequesterNoticeCard(outcome, delivery, entries, loc), 'interactive');
  })().catch(err => logger.warn(`grant requester notice (${outcome}) failed: ${err}`));
}

function deferRepoCardWithdraw(larkAppId: string | undefined, messageId: string | undefined): void {
  if (!larkAppId || !messageId) return;
  // Let the card-action promise resolve so the SDK can send its callback ACK
  // before the original card disappears. A microtask is too early here: it may
  // run before the SDK continuation that serializes and writes the ACK frame.
  setImmediate(() => {
    void deleteMessage(larkAppId, messageId)
      .catch(err => logger.debug(`Repo card withdraw (post-callback) failed: ${err}`));
  });
}

/**
 * Commit a resolved working directory onto a repo-select session: pin it, then
 * either fork the pending CLI (first selection) or close + recreate the session
 * (mid-session switch). Shared by the dropdown flow, the worktree flow (which
 * funnels back in with the freshly created worktree path) and the manual
 * directory-entry form. Extracted to module scope so the form-submit branch can
 * reuse the exact same spawn/switch path instead of duplicating it.
 */
type RepoCommitContext = Parameters<typeof commitRepoSelection>[0];

interface TopicStartCommit {
  model?: string;
  rawModelCommand?: boolean;
  modelStillAllowed: () => boolean;
}

type PreparedWorktree = NonNullable<import('../../types.js').PendingRepoSetup['preparedWorktree']>;

function preparedWorktreePaths(prepared: PreparedWorktree): string[] {
  return prepared.worktrees?.map(worktree => worktree.path)
    ?? (prepared.repoDirs?.length ? prepared.repoDirs : [prepared.creation.path]);
}

async function preparedWorktreePushTargets(prepared: PreparedWorktree): Promise<Array<{ path: string; branch: string }>> {
  if (prepared.worktrees) return prepared.worktrees;
  // Records written before exact per-repository branches were introduced carry
  // enough information for a single worktree. For multi-repo, never split the
  // aggregate display label: read each actual checkout, falling back to the
  // explicitly requested branch shared by that legacy creation.
  if (prepared.sources.length === 1) {
    return [{ path: prepared.creation.path, branch: prepared.creation.branch }];
  }
  const targets: Array<{ path: string; branch: string }> = [];
  for (const path of prepared.repoDirs ?? []) {
    const branch = await readWorktreeCurrentBranch(path) ?? prepared.requestedBranch;
    if (branch) targets.push({ path, branch });
  }
  return targets;
}

function topicStartCanConfirm(ds: DaemonSession, operatorOpenId: string | undefined): boolean {
  return !!operatorOpenId && (operatorOpenId === ds.session.ownerOpenId
    || canOperate(ds.larkAppId, ds.chatId, operatorOpenId));
}

async function confirmTopicStart(
  ctx: RepoCommitContext,
  form: Record<string, unknown>,
  worktree: boolean,
  projects: ProjectInfo[] | undefined,
) {
  const { ds, cardMessageId, operatorOpenId, activeSessions } = ctx;
  const loc = localeForBot(ds.larkAppId);
  const notice = (key: Parameters<typeof t>[0], type = 'warning') => ({
    toast: { type, content: t(key, undefined, loc) },
  });
  const key = activeSessionKey(ds);
  const sessionId = ds.session.sessionId;
  const current = () => activeSessions.get(key) === ds && ds.session.sessionId === sessionId && ds.pendingRepo
    && ds.session.pendingRepoSetup?.requiresConfirmation && isActiveRepoCard(ds, cardMessageId)
    && topicStartCanConfirm(ds, operatorOpenId);
  if (!current()) return notice('card.repo.toast_stale_picker');
  if (ds.worktreeCreating || ds.pendingRepoCommitInFlight) return notice('cmd.repo.worktree_in_progress', 'info');

  const input = (key: string) => typeof form[key] === 'string' ? form[key].trim() : '';
  const chosenDir = input('topic_start_path') || input('topic_start_repo');
  const useDefaultDir = !chosenDir || chosenDir === TOPIC_START_DEFAULT;
  const dirPath = useDefaultDir ? getSessionWorkingDir(ds) : chosenDir;
  const directory = worktree ? undefined : validateWorkingDir(dirPath, loc);
  if (directory && !directory.ok) return notice('card.topic_start.path_required', 'error');
  const worktreePaths = worktree ? stringListFromLarkMultiSelect(form.topic_start_worktree_repos) : [];
  if (worktree && !worktreePaths.length) return notice('card.repo.worktree_empty', 'error');
  if (worktreePaths.some(path => !validateWorkingDir(path, loc).ok)) {
    return notice('card.topic_start.path_required', 'error');
  }

  const chosenModel = input('topic_start_model');
  const rawModelCommand = topicStartRawInputSelectsModel(ds.pendingRawInput);
  const model = !rawModelCommand && chosenModel && chosenModel !== TOPIC_START_DEFAULT ? chosenModel : undefined;
  const branch = worktree ? input('topic_start_branch') || undefined : undefined;
  let modelStillAllowed = () => true;
  ds.pendingRepoCommitInFlight = true;
  try {
    if (model) {
      const validPin = () => topicStartCanChooseModel(ds)
        && !validateModelPin({ model }, topicStartModelTarget(ds)) && !authorizeSessionPinModel(ds, model);
      if (!validPin()) return notice('card.topic_start.model_changed');
      const catalog = await sessionModelPickerData(ds, { includeLoad: false });
      modelStillAllowed = () => catalog.canApply() && catalog.models.includes(model) && validPin();
      if (!modelStillAllowed()) return notice('card.topic_start.model_changed');
    }
    if (branch && !await isValidBranchName(branch)) return notice('card.topic_start.invalid_branch', 'error');
  } finally {
    ds.pendingRepoCommitInFlight = false;
  }
  if (!current()) return notice('card.repo.toast_stale_picker');
  const topicStart: TopicStartCommit = { model, rawModelCommand, modelStillAllowed };
  if (worktree) return startRepoCardWorktree(ctx, worktreePaths, projects, { branch, topicStart });

  if (!directory?.ok) return notice('card.topic_start.path_required', 'error');
  const path = directory.resolvedPath;
  try {
    const started = await commitRepoSelection(ctx, path, pathBasename(path) || path, {
      pinWorkingDir: !useDefaultDir, topicStart,
    });
    if (started) return undefined;
    if (activeSessions.get(key) === ds && !ds.pendingRepo && ds.session.initialUserTurnPending === true && !ds.worker) {
      return notice('cmd.stop.stopped', 'info');
    }
  } catch (err) {
    logger.warn(`[${tag(ds)}] Topic startup failed: ${String(err)}`);
  }
  return notice('card.topic_start.failed', 'error');
}

function startRepoCardWorktree(
  commitCtx: RepoCommitContext,
  selectedWorktreePaths: string[],
  cached: ProjectInfo[] | undefined,
  options: { branch?: string; parentPath?: string; topicStart?: TopicStartCommit },
) {
  const { ds: targetDs, rootId, operatorOpenId, activeSessions, sessionReply } = commitCtx;
  const selectedPath = selectedWorktreePaths[0]!;
  const locTarget = localeForBot(targetDs.larkAppId);
  const sessionStillActive = () => activeSessions.get(activeSessionKey(targetDs)) === targetDs;
  const stillAuthorized = () => topicStartCanConfirm(targetDs, operatorOpenId);
  // Worktree creation involves a `git fetch` that can take many seconds —
  // ack the card action immediately with a toast and finish asynchronously.
  // On failure the card (and pendingRepo state) stays put so the user can
  // pick again or fall back to a plain switch.
  if (targetDs.worktreeCreating || targetDs.pendingRepoCommitInFlight) {
    // The async path escapes the card-action in-flight dedup — gate repeats
    // here, or two creations would race and the loser's commitSelection
    // would yank the session the winner just spawned.
    return { toast: { type: 'info', content: t('cmd.repo.worktree_in_progress', undefined, locTarget) } };
  }
  const initialParentPath = options.parentPath;
  if (selectedWorktreePaths.length > 1 && (initialParentPath || options.topicStart)) {
    const duplicateNames = duplicateMultiWorktreeChildNames(selectedWorktreePaths, cached);
    if (duplicateNames.length > 0) {
      return { toast: { type: 'error', content: t('card.repo.worktree_child_conflict', { names: duplicateNames.join(', ') }, locTarget) } };
    }
  }
  targetDs.worktreeCreating = true;
  // Session generation snapshot: if another selection lands while git runs
  // (pendingRepo consumed, or the session swapped), committing this worktree
  // afterwards would kill that fresh session — notify instead of switching.
  const startSessionId = targetDs.session.sessionId;
  const wasPending = !!targetDs.pendingRepo;
  const sessionChanged = () =>
    !sessionStillActive() ||
    targetDs.session.sessionId !== startSessionId ||
    !!targetDs.pendingRepo !== wasPending;
  // #4961: the interactive repo-card worktree flow echoes host paths to the
  // same group/topic anchor; apply the audience gate (group → redact even for
  // an admin; private admin → raw; switch off → raw).
  const wtRedact = worktreeNoticeRedacted(targetDs.larkAppId, targetDs.chatType, operatorOpenId);
  const replyWt = (content: string, ...literalPaths: Array<string | undefined>) =>
    sessionReply(rootId, wtRedact ? scrubWorktreeNoticeText(targetDs.larkAppId, content, undefined, locTarget, literalPaths) : content);
  const notSwitched = async (creation: { path: string; branch: string }, when: string) => {
    logger.info(`[${tag(targetDs)}] Worktree ${creation.path} created but session changed ${when} — not switching`);
    await replyWt(t('cmd.repo.worktree_created_not_switched', { path: creation.path, branch: creation.branch }, locTarget), creation.path);
  };
  const setup = options.topicStart ? targetDs.session.pendingRepoSetup : undefined;
  const prepared = setup?.preparedWorktree;
  const preparedPaths = prepared ? preparedWorktreePaths(prepared) : [];
  const reuse = prepared && preparedPaths.length === selectedWorktreePaths.length
    && prepared.requestedBranch === options.branch
    && prepared.sources.length === selectedWorktreePaths.length
    && prepared.sources.every((path, index) => path === selectedWorktreePaths[index])
    && [prepared.creation.path, ...preparedPaths].every(path => validateWorkingDir(path, locTarget).ok)
    ? prepared : undefined;
  void (async () => {
    try {
      let creation;
      // Track each successful (sourceRepo → created worktree) so a later repo's
      // failure in a multi-repo batch can roll the earlier ones back instead of
      // leaking orphaned worktree dirs/branches.
      const created: Array<{ repo: string; result: { path: string; branch: string; baseRef: string } }> = [];
      try {
        const branch = options.branch;
        const slug = branch || reuse ? undefined : await worktreeSlugFromContextAI(targetDs.session.title, targetDs.pendingPrompt);
        const parentPath = initialParentPath ?? (selectedWorktreePaths.length > 1 && options.topicStart
          ? multiWorktreeParentPath(selectedWorktreePaths, branch ?? slug ?? 'worktree') : undefined);
        if (sessionChanged()) return;
        if (options.topicStart && (!options.topicStart.modelStillAllowed() || !stillAuthorized())) {
          await replyWt(t('card.topic_start.model_changed', undefined, locTarget));
          return;
        }
        for (const repoPath of reuse ? [] : selectedWorktreePaths) {
          const result = await createRepoWorktree(repoPath, {
            branch,
            slug,
            worktreePath: selectedWorktreePaths.length > 1 && parentPath
              ? join(parentPath, worktreeChildNameForRepo(repoPath, cached))
              : undefined,
          });
          created.push({ repo: repoPath, result });
        }
        for (const c of created) await recordCreatedWorktree(targetDs.larkAppId, c.result);
        creation = reuse?.creation ?? (selectedWorktreePaths.length > 1 && parentPath
          ? {
              path: parentPath,
              branch: branch ?? created.map(c => c.result.branch).join(', '),
              baseRef: Array.from(new Set(created.map(c => c.result.baseRef))).join(', '),
            }
          : created[0]!.result);
      } catch (e) {
        // The repo that threw is the one right after the last success.
        const failedRepo = selectedWorktreePaths[created.length] ?? selectedPath;
        const errMsg = e instanceof Error ? e.message : String(e);
        logger.warn(`[${tag(targetDs)}] Worktree creation failed for ${failedRepo}: ${errMsg}`);
        let rolledBack = 0;
        for (const c of created) {
          try { await removeRepoWorktree(c.repo, c.result.path); rolledBack++; }
          catch (re) { logger.warn(`[${tag(targetDs)}] rollback of ${c.result.path} failed: ${re instanceof Error ? re.message : re}`); }
        }
        await replyWt(rolledBack > 0
          ? t('card.repo.worktree_rolled_back', { repo: pathBasename(failedRepo), error: errMsg, count: rolledBack }, locTarget)
          : t('cmd.repo.worktree_failed', { error: errMsg }, locTarget), ...attachedWorktreePaths(e), failedRepo, ...created.map(c => c.result.path));
        return;
      }
      if (sessionChanged()) return notSwitched(creation, 'mid-flight');
      const repoDirs = reuse?.repoDirs ?? (created.length > 1 ? created.map(c => c.result.path) : undefined);
      // A new opening may have replaced the journal object while Git ran.
      const journal = setup && targetDs.session.pendingRepoSetup;
      if (journal && !reuse) {
        const old = journal.preparedWorktree;
        journal.preparedWorktree = {
          sources: selectedWorktreePaths,
          requestedBranch: options.branch,
          creation,
          repoDirs,
          worktrees: created.map(c => ({ path: c.result.path, branch: c.result.branch })),
        };
        try { sessionStore.updateSession(targetDs.session); }
        catch (err) {
          journal.preparedWorktree = old;
          logger.warn(`[${tag(targetDs)}] Could not save prepared worktree: ${String(err)}`);
        }
      }
      // Riff cannot clone a local-only branch. Fresh creations and restored/rejected
      // retries both publish every exact per-repository branch before commit+fork;
      // push remains best-effort, with the existing default-branch warning on failure.
      if (nextSessionUsesRiffBackend(targetDs)) {
        const worktreesToPush = reuse
          ? await preparedWorktreePushTargets(reuse)
          : created.map(c => ({ path: c.result.path, branch: c.result.branch }));
        for (const worktree of worktreesToPush) {
          try {
            await pushWorktreeBranch(worktree.path, worktree.branch);
          } catch (e) {
            const errMsg = e instanceof Error ? e.message : String(e);
            logger.warn(`[${tag(targetDs)}] riff worktree branch push failed (${worktree.branch}): ${errMsg}`);
            await replyWt(t('card.repo.riff_worktree_push_failed', { branch: worktree.branch, error: errMsg }, locTarget), worktree.path);
          }
        }
      }
      if (!options.topicStart) await replyWt(t('cmd.repo.worktree_created', {
        path: creation.path, branch: creation.branch, base: creation.baseRef,
      }, locTarget), creation.path);
      // The reply above awaited a Lark round-trip — a plain switch (which is
      // NOT gated by worktreeCreating) can land in that window. Re-check
      // right before committing, or we'd kill the session it just spawned.
      if (sessionChanged()) return notSwitched(creation, 'during reply');
      try {
        // The "worktree 已创建：…" notice above already confirms the switch —
        // suppress commitRepoSelection's own "已选择/已切换" to avoid a dup.
        const started = await commitRepoSelection(commitCtx, creation.path, `${pathBasename(creation.path)} (${creation.branch})`, {
          suppressConfirmReply: !options.topicStart,
          topicStart: options.topicStart,
          // 多仓：把按用户选择顺序创建的 worktree 目录 stamp 到 session，
          // riff 按此显式列表（而非目录扫描）推导 repos，首仓为 primary。
          riffRepoDirs: repoDirs,
        });
        if (!started && options.topicStart && !sessionChanged()) {
          await replyWt(t('card.topic_start.failed', undefined, locTarget));
        }
      } catch (e) {
        // The worktree DOES exist at this point — only the switch failed.
        // Don't report it as a creation failure, or the user retries and
        // trips over "worktree target already exists".
        logger.warn(`[${tag(targetDs)}] Worktree ${creation.path} created but switching failed: ${e instanceof Error ? e.message : e}`);
        await replyWt(t('cmd.repo.worktree_switch_failed', { path: creation.path, error: e instanceof Error ? e.message : String(e) }, locTarget), creation.path);
      }
    } finally {
      targetDs.worktreeCreating = false;
    }
  })().catch(error => logger.warn(`[${tag(targetDs)}] Repo card worktree completion failed: ${String(error)}`));
  return { toast: { type: 'info', content: t('card.repo.toast_worktree_creating', undefined, locTarget) } };
}

/** The recovery card outlived its purpose (the directory came back, or `/cd`
 *  moved the session): say so and take the card down. */
async function retireMootRecoveryCard(ctx: RepoCommitContext): Promise<void> {
  const { ds, rootId, cardMessageId, larkAppId, sessionReply } = ctx;
  const cardToWithdraw = cardMessageId ?? ds.repoCardMessageId;
  markRepoCardConsumed(ds, cardToWithdraw);
  ds.repoCardMessageId = undefined;
  ds.workingDirRecovery = undefined;
  await sessionReply(rootId, t('card.repo.recovery_resolved', undefined, localeForBot(ds.larkAppId)));
  deferRepoCardWithdraw(larkAppId, cardToWithdraw);
}

/** Point a session whose directory was deleted at `dirPath`, keeping the
 *  session and its CLI conversation: the same retirement as `/cd`, so nothing
 *  keeps running against the old path — a backing pane left over from before
 *  the deletion would otherwise be re-attached instead of a CLI started here.
 *  The next message resumes in `dirPath`. */
async function moveSessionForRecovery(
  ctx: RepoCommitContext,
  dirPath: string,
  riffRepoDirs?: string[],
): Promise<boolean> {
  const { ds, rootId, cardMessageId, larkAppId, activeSessions, sessionReply } = ctx;
  const targetSessionId = ds.session.sessionId;
  const cardToWithdraw = cardMessageId ?? ds.repoCardMessageId;
  const outcome = await withBotTurnMutation(ds.larkAppId, async () => {
    const current = [...activeSessions.values()].find(
      candidate => candidate.session.sessionId === targetSessionId
        && candidate.session.status === 'active',
    );
    if (!current || current !== ds) return { status: 'gone' as const };
    if (hasProtectedSessionMutationOwnership(current)) {
      return { status: 'pending' as const, message: sessionMutationBlockedMessage(current, 'switch_repo') };
    }
    const suspended = !current.adoptedFrom && suspendWorker(current, 'working_dir_changed');
    if (!suspended) killWorker(current);
    repinSessionWorkingDir(current, dirPath);
    current.session.riffRepoDirs = riffRepoDirs;
    sessionStore.updateSession(current.session);
    markRepoCardConsumed(current, cardToWithdraw);
    current.repoCardMessageId = undefined;
    current.workingDirRecovery = undefined;
    return { status: 'moved' as const };
  });
  if (outcome.status === 'pending') {
    await sessionReply(rootId, outcome.message);
    return false;
  }
  if (outcome.status === 'gone') return false;
  deferRepoCardWithdraw(larkAppId, cardToWithdraw);
  return true;
}

export async function commitRepoSelection(
  ctx: {
    ds: DaemonSession;
    rootId: string;
    cardMessageId?: string;
    larkAppId?: string;
    operatorOpenId?: string;
    activeSessions: Map<string, DaemonSession>;
    sessionReply: (rid: string, content: string, msgType?: string, turnId?: string) => Promise<string>;
    prepareTurn?: (ds: DaemonSession, turnId: string) => Promise<void> | undefined;
  },
  dirPath: string,
  dirLabel: string,
  // The worktree flow already posted a precise "worktree 已创建：path 分支 …"
  // line before funnelling in here — suppress the redundant "已选择/已切换"
  // confirmation so the user sees a single message, not two.
  opts?: {
    suppressConfirmReply?: boolean;
    confirmReplyText?: string;
    pinWorkingDir?: boolean;
    riffRepoDirs?: string[];
    topicStart?: TopicStartCommit;
  },
): Promise<boolean> {
  const { ds, rootId, cardMessageId, larkAppId, operatorOpenId, activeSessions, sessionReply, prepareTurn } = ctx;
  const locTarget = localeForBot(ds.larkAppId);
  // #4961: a mid-session repo/worktree switch closes the old session and posts
  // its closed card (old workingDir + resume command) and close-failure errors
  // into the same group/topic anchor. Apply the same audience gate; the
  // ephemeral attempt stays raw (private to the operator), only the visible
  // reply fallback is scrubbed at its call site.
  const repoRedact = worktreeNoticeRedacted(ds.larkAppId, ds.chatType, operatorOpenId);
  const scrubRepoText = (s: string, ...literalPaths: Array<string | undefined>): string =>
    repoRedact ? scrubWorktreeNoticeText(ds.larkAppId, s, ds.session.workingDir, locTarget, literalPaths) : s;
  const scrubRepoCard = (cardJson: string): string =>
    scrubWorktreeCardForAudience(ds.larkAppId, ds.chatType, operatorOpenId, cardJson, ds.session.workingDir, locTarget);
  // `/close` deletes the active-map entry without touching sessionId or
  // pendingRepo — identity against the map is the only tell that the session
  // this flow captured is gone. Checked alongside the generation snapshots.
  const repoSessionKey = activeSessionKey(ds);
  const sessionStillActive = () => activeSessions.get(repoSessionKey) === ds;
  const commitGenSessionId = ds.session.sessionId;
  const pinWorkingDir = opts?.pinWorkingDir !== false;
  const topicStart = opts?.topicStart;
  const requiresConfirmation = ds.pendingRepo && ds.session.pendingRepoSetup?.requiresConfirmation;
  if (!!topicStart !== !!requiresConfirmation) return false;

  // Card callbacks are replayable. Only the currently published picker may
  // mutate this session; a withdrawn/replaced card must stay stale even after
  // the activation FIFO eventually settles. Internal auto-worktree commits do
  // not originate from a card and deliberately omit cardMessageId.
  if (cardMessageId !== undefined
    && (!ds.repoCardMessageId || cardMessageId !== ds.repoCardMessageId)) {
    logger.warn(
      `[${tag(ds)}] Ignoring stale repo-card callback ${cardMessageId} `
      + `(current=${ds.repoCardMessageId ?? 'none'})`,
    );
    return false;
  }

  // A live REMOTE generation (Riff or Mojo) cannot use the generic
  // close-and-refork branch. Remote teardown is a prepare/commit protocol; a
  // failed cancellation followed by forkWorker would reach the double-fork
  // kill and orphan the still-live remote task. Require an explicit /close
  // before any card, worktree, or manual-directory selection can replace this
  // generation. (Fourth-round review: the riff-only predicate left the card
  // entry point open for mojo.)
  if (!ds.pendingRepo && isRemoteBackendSession(ds)) {
    await sessionReply(rootId, t('cmd.cd.remote_unsupported', undefined, locTarget));
    logger.warn(`[${tag(ds)}] Repo switch refused: remote session requires explicit close before replacement`);
    return false;
  }

  // A first message whose start was refused because the directory it fell back
  // to is missing still owns the session (staged for repo selection), so the
  // guard below would turn the recovery card away. That message is what the
  // card is for: back in front of its picker, the selection starts it there.
  if (!ds.pendingRepo && cardMessageId !== undefined
    && ds.workingDirRecovery?.cardMessageId === cardMessageId) {
    reclaimUnstartedOpening(ds, cardMessageId);
  }

  if (!ds.pendingRepo
    && hasProtectedSessionMutationOwnership(ds)) {
    await sessionReply(
      rootId,
      sessionMutationBlockedMessage(ds, 'switch_repo'),
    );
    return false;
  }

  // The working-directory recovery card moves the SAME session (like `/cd`);
  // it must never reach the mid-session switch below, which closes it.
  if (!ds.pendingRepo && cardMessageId !== undefined
    && ds.workingDirRecovery?.cardMessageId === cardMessageId) {
    if (!workingDirRecoveryPending(ds)) {
      await retireMootRecoveryCard(ctx);
      return false;
    }
    const moved = await moveSessionForRecovery(ctx, dirPath, opts?.riffRepoDirs);
    if (moved) {
      await sessionReply(rootId, scrubRepoText(t(
        opts?.suppressConfirmReply ? 'card.repo.recovery_resend_hint' : 'card.repo.recovery_switched',
        { path: dirPath },
        locTarget,
      ), dirPath));
      logger.info(`[${tag(ds)}] Working directory recovered: session moved to ${dirPath}`);
    }
    return moved;
  }

  if (ds.pendingRepo) {
    const targetSessionId = ds.session.sessionId;
    let claimedInitialUserTurn = false;
    let initialUserTurnAccepted = false;
    ds.pendingRepoCommitInFlight = true;
    try {
      const started = await withBotTurnMutation(ds.larkAppId, async () => {
      const current = [...activeSessions.values()].find(
        candidate => candidate.session.sessionId === targetSessionId
          && candidate.session.status === 'active',
      );
      if (!current || current !== ds || !current.pendingRepo) return { kind: 'not_started' as const };
      // "Start directly" launches in the resolved default cwd without pinning
      // HOME onto the session for sibling-bot inheritance.
      const applyDirectory = (): void => {
        if (pinWorkingDir) {
          ds.workingDir = dirPath;
          bindSessionWorkingDir(ds.session, dirPath);
        }
        // riff 多仓 stamp：只有多仓 worktree 流显式传入（保留用户选择顺序，首仓=primary）；
        // 其它选仓路径一律清除旧 stamp——workingDir 变了，旧的多仓组合不再成立。
        ds.session.riffRepoDirs = opts?.riffRepoDirs;
      };
      const selfBot = getBot(ds.larkAppId);
      const botCfg = selfBot.config;
      const effectiveCliId = sessionCliId(ds);
      const openingTurnIdAtStart = pendingOpeningTurnId(ds);
      const hadOpeningAtStart = hasBufferedPendingOpening(ds);
      const wasAutoWorktree = ds.session.pendingRepoSetup?.mode === 'auto_worktree'
        || ds.pendingOpeningStop?.setupMeta?.mode === 'auto_worktree';

      const topicStartStillValid = (): boolean => !topicStart || (
        sessionStillActive()
        && ds.pendingRepo === true
        && ds.session.sessionId === commitGenSessionId
        && isActiveRepoCard(ds, cardMessageId)
        && topicStartCanConfirm(ds, operatorOpenId)
        && topicStart.modelStillAllowed()
        && (pinWorkingDir || resolvePath(getSessionWorkingDir(ds)) === dirPath)
        && validateWorkingDir(dirPath, locTarget).ok
      );

      const finishCancelledOpening = async (expectedTurnId?: string) => {
        if (!topicStartStillValid()) {
          return { kind: 'not_started' as const };
        }
        const workerPool = hasPendingQueuedActivationTail(ds.session)
          ? await import('../../core/worker-pool.js')
          : undefined;
        const promote = workerPool?.promoteQueuedActivationTail ?? (() => false);
        const outcome = await settleCancelledPendingOpeningInCommit(ds, {
          expectedTurnId,
          pinWorkingDir: applyDirectory,
          commitLaunchSelection: topicStart ? () => {
            const prior = {
              runtimeDir: ds.workingDir,
              workingDir: ds.session.workingDir,
              riffRepoDirs: ds.session.riffRepoDirs ? [...ds.session.riffRepoDirs] : undefined,
              modelPin: ds.session.modelPin,
            };
            const writeOptions = topicStart.model ? { modelPinWrite: true as const } : undefined;
            let saved = false;
            try {
              applyDirectory();
              if (topicStart.model) {
                const pin: ModelPin = {
                  model: topicStart.model, source: 'card', setBy: operatorOpenId!, setAt: new Date().toISOString(),
                };
                ds.session.modelPin = markRoutePin(ds.session, retainPinEffort(pin, prior.modelPin, effectiveCliId));
              }
              sessionStore.updateSession(ds.session, writeOptions);
              saved = true;
            } catch (err) {
              ds.workingDir = prior.runtimeDir;
              ds.session.workingDir = prior.workingDir;
              ds.session.riffRepoDirs = prior.riffRepoDirs;
              ds.session.modelPin = prior.modelPin;
              throw err;
            }
            return () => {
              ds.workingDir = prior.runtimeDir;
              ds.session.workingDir = prior.workingDir;
              ds.session.riffRepoDirs = prior.riffRepoDirs;
              ds.session.modelPin = prior.modelPin;
              if (saved) sessionStore.updateSession(ds.session, writeOptions);
            };
          } : undefined,
          retainTopicStartRetry: !!topicStart,
          ensureSessionWhiteboard,
          prepareTurn,
          canPrepareTurn: (target, turnId) =>
            workerPool?.canPrepareQueuedActivationTailTurn(target, turnId) ?? false,
          isStillCurrent: () => sessionStillActive()
            && ds.session.sessionId === commitGenSessionId
            && topicStartStillValid(),
          isCodexApp: effectiveCliId === 'codex-app',
          wasAutoWorktree,
          promoteQueuedActivationTail: (target, promoteOpts) =>
            typeof promote === 'function' ? promote(target, promoteOpts) : false,
          forkWorker,
          observeAutoWorktreeReaction: (target, sourceMessageId, turnId) =>
            observeAutoWorktreeOpeningReaction(target, sourceMessageId, turnId, sessionStillActive),
          markInitialUserTurnPending,
          publishAttentionPatch,
        });
        if (outcome.kind === 'aborted' || outcome.kind === 'retry_pending') {
          return { kind: 'not_started' as const };
        }
        if (outcome.kind === 'promoted_tail' && outcome.forkAccepted) {
          initialUserTurnAccepted = true;
        }
        return {
          kind: 'cancelled' as const,
          cancelledTurnId: outcome.cancelledTurnId,
          promotedForked: outcome.kind === 'promoted_tail' && outcome.forkAccepted,
        };
      };

      if (shouldSettleCancelledOpeningInCommit(ds, hadOpeningAtStart, openingTurnIdAtStart)) {
        return finishCancelledOpening(openingTurnIdAtStart);
      }

      if (!topicStart) {
        applyDirectory();
        sessionStore.updateSession(ds.session);
      }

      // Keep pendingRepo=true across this await. New topic messages therefore
      // remain buffered on this same session instead of racing a worker-null
      // safety-net fork. Snapshot every pending field only after it settles.
      const needsPromptContext = !ds.pendingRawInput ||
        (ds.pendingPrompt?.trim().length ?? 0) > 0 ||
        (ds.pendingAttachments?.length ?? 0) > 0 ||
        (ds.pendingAttachmentRefusals?.length ?? 0) > 0 ||
        (ds.pendingFollowUps?.length ?? 0) > 0 ||
        ds.pendingChatContext !== undefined ||
        ds.pendingGroupJoinContext !== undefined;
      const availableBots = needsPromptContext
        ? await getAvailableBots(ds.larkAppId, ds.chatId)
        : [];
      if (!sessionStillActive() || ds.session.sessionId !== commitGenSessionId ||
          !ds.pendingRepo || (ds.worker && !ds.worker.killed)) {
        logger.warn(`[${tag(ds)}] Session changed while preparing the pending-CLI prompt (${commitGenSessionId} → ${ds.session.sessionId}, active=${sessionStillActive()}, pending=${!!ds.pendingRepo}, worker=${!!ds.worker}) — aborting this fork`);
        return { kind: 'not_started' as const };
      }
      const postBotsTurnId = pendingOpeningTurnId(ds) ?? openingTurnIdAtStart;
      if (shouldSettleCancelledOpeningInCommit(ds, hasBufferedPendingOpening(ds), postBotsTurnId)) {
        return finishCancelledOpening(postBotsTurnId);
      }

      const pendingPrompt = ds.pendingPrompt ?? '';
      const pendingRawInput = ds.pendingRawInput;
      // Raw-input cold start still wraps any input buffered while the repo card
      // was pending — see the skip_repo branch for the rationale.
      const hasBufferedInput =
        pendingPrompt.trim().length > 0 ||
        ds.pendingCodexAppText !== undefined ||
        (ds.pendingAttachments?.length ?? 0) > 0 ||
        (ds.pendingAttachmentRefusals?.length ?? 0) > 0 ||
        (ds.pendingFollowUps?.length ?? 0) > 0 ||
        ds.pendingChatContext !== undefined ||
        ds.pendingGroupJoinContext !== undefined;
      // Nothing to submit at all (session created by a bare `/repo`, i.e. the
      // message IS the command). Boot the CLI idle instead of burning an empty
      // `<user_message>` opening on it, and mark the session so the user's NEXT
      // real message becomes the new-topic first turn. Mirrors the text
      // `/repo` path in command-handler's forkPendingCli.
      const emptyStart = !pendingRawInput && !hasBufferedInput;
      if (!pendingRawInput || hasBufferedInput) ensureSessionWhiteboard(ds);
      // Claim exactly when this commit will construct an opening. Raw cold start
      // may carry that opening as pendingFollowUpInput on the same accepted fork.
      if (hasBufferedInput) claimedInitialUserTurn = claimInitialUserTurn(ds);
      const wrappedInput = hasBufferedInput
        ? buildNewTopicCliInput(
            pendingPrompt,
            ds.session.sessionId,
            effectiveCliId,
            sessionCliPathOverride(ds.session, botCfg),
            ds.pendingAttachments,
            ds.pendingMentions,
            availableBots,
            ds.pendingFollowUps,
            { name: selfBot.botName, openId: selfBot.botOpenId },
            locTarget,
            ds.pendingSender,
            {
              larkAppId: ds.larkAppId,
              chatId: ds.chatId,
              whiteboardId: ds.session.whiteboardId,
              substituteTrigger: ds.pendingSubstituteTrigger,
              displayText: [ds.pendingCodexAppText, ...(ds.pendingCodexAppFollowUps ?? [])].filter(Boolean).join('\n\n'),
              codexAppText: ds.pendingCodexAppText,
              acceptedInput: ds.pendingAcceptedInput,
              codexAppApplicationContext: ds.pendingCodexAppApplicationContext,
              codexAppMessageContext: ds.pendingCodexAppMessageContext,
              codexAppFollowUps: ds.pendingCodexAppFollowUps,
              codexAppFollowUpContexts: ds.pendingCodexAppFollowUpContexts,
              ...(ds.pendingAttachmentRefusals?.length ? { attachmentRefusals: ds.pendingAttachmentRefusals } : {}),
              chatContext: ds.pendingChatContext,
              groupJoinContext: ds.pendingGroupJoinContext,
              // Repo selection commits the original fresh launch. Restoring
              // the pending card does not turn it into a CLI resume.
              larkToolResume: false,
              // #794 后续：opening 走 hook 注入（sender/mentions 进 envelope，PTY 文本
              // 只剩正文）。turnId 与下方 forkWorker 的权威 turnId 一致；raw 命令冷启动
              // 的 buffered follow-up 走 raw_input IPC 延迟发送，turnId 权威流不同，不启用。
              turnId: pendingRawInput
                ? undefined
                : (ds.pendingTurnId ?? ds.session.pendingRepoSetup?.turnId),
              sessionBackendType: plannedOpeningBackendType(ds, effectiveCliId, botCfg),
              promptInjection: sessionPromptInjection(ds),
            },
          )
        : undefined;
      const prompt = pendingRawInput ? '' : (wrappedInput ?? '');
      const openingInput = !pendingRawInput && wrappedInput
        && typeof ds.pendingPromptEnqueuedAt === 'number'
        && Number.isFinite(ds.pendingPromptEnqueuedAt) && ds.pendingPromptEnqueuedAt >= 0
        ? { ...wrappedInput, enqueuedAt: ds.pendingPromptEnqueuedAt }
        : prompt;
      // Last-line defence: prompt prep awaited above — if anything replaced
      // OR closed the session in that window, forking now would clobber it
      // (or resurrect a /close'd session).
      if (!sessionStillActive() || ds.session.sessionId !== commitGenSessionId) {
        logger.warn(`[${tag(ds)}] Session replaced or closed while preparing the pending-CLI prompt (${commitGenSessionId} → ${ds.session.sessionId}, active=${sessionStillActive()}) — aborting this fork`);
        return { kind: 'not_started' as const };
      }
      // Keep the reservation and every buffered opening field intact through
      // forkWorker's synchronous pre-accept/write-ahead phase. If it throws,
      // the user can retry this exact selection without losing the first turn.
      const pendingTurnId = ds.pendingTurnId ?? ds.session.pendingRepoSetup?.turnId;
      if (!emptyStart && pendingTurnId) await prepareTurn?.(ds, pendingTurnId);
      if (!sessionStillActive() || ds.session.sessionId !== commitGenSessionId
        || !ds.pendingRepo || (ds.worker && !ds.worker.killed)) {
        logger.warn(`[${tag(ds)}] Session changed while preparing pending-CLI turn identity (${commitGenSessionId} → ${ds.session.sessionId}) — aborting this fork`);
        return { kind: 'not_started' as const };
      }
      const postPrepareTurnId = ds.pendingRawTurnId ?? pendingTurnId;
      if (!emptyStart && isPendingOpeningCancelled(ds, postPrepareTurnId)) {
        return finishCancelledOpening(postPrepareTurnId);
      }
      if (!topicStartStillValid()) {
        return { kind: 'not_started' as const };
      }
      const priorPendingFollowUpInput = ds.pendingFollowUpInput;
      if (pendingRawInput && hasBufferedInput && wrappedInput) {
        ds.pendingFollowUpInput = buildPendingRawFollowUp(
          ds, wrappedInput, effectiveCliId === 'codex-app' && botCfg.codexAppCleanInput === true,
        );
      }
      if (pendingRawInput) rememberLastCliInput(ds, pendingRawInput, pendingRawInput, ds.pendingRawTurnId ?? ds.pendingTurnId ?? ds.session.pendingRepoSetup?.turnId);
      else if (hasBufferedInput && wrappedInput) rememberLastCliInput(ds, pendingPrompt, wrappedInput, ds.pendingTurnId ?? ds.session.pendingRepoSetup?.turnId);
      // 被 @ 回执的来源记录挂在交给 forkWorker 的同一 turnId 上（turn_terminal 带回的就是它）；
      // raw 冷启动的 turnId 不经 forkWorker，而是在 prompt_ready 随 raw_input 下发，这里不记。
      if (!emptyStart && !pendingRawInput && pendingTurnId) {
        recordTurnExplicitMention(ds, pendingTurnId, ds.pendingInlineMention === true || messageMentionsBot(
          { mentions: ds.pendingMentions },
          ds.larkAppId,
          selfBot.botOpenId,
        ));
      }
      const opening = !emptyStart && !pendingRawInput && pendingTurnId ? {
        turnId: pendingTurnId,
        ...(ds.pendingTrustedCaller ? { trustedCaller: ds.pendingTrustedCaller } : {}),
      } : false;
      const sourceMessageId = opening && ds.session.pendingRepoSetup?.mode === 'auto_worktree'
        ? ds.session.turnReplyContexts?.[opening.turnId]?.sourceMessageId : undefined;
      const launch = () => (opening && sourceMessageId
        ? forkWorker(ds, openingInput, opening, observeAutoWorktreeOpeningReaction(ds, sourceMessageId, opening.turnId, sessionStillActive))
        : forkWorker(ds, openingInput, opening)) !== false;
      if (!topicStart) {
        if (!launch()) {
          ds.pendingFollowUpInput = priorPendingFollowUpInput;
          return { kind: 'not_started' as const };
        }
      } else {
        const prior = {
          runtimeDir: ds.workingDir, workingDir: ds.session.workingDir,
          workingDirSource: ds.session.workingDirSource,
          riffRepoDirs: ds.session.riffRepoDirs, modelPin: ds.session.modelPin,
        };
        const writeOptions = topicStart.model ? { modelPinWrite: true as const } : undefined;
        let saved = false;
        let accepted = false;
        try {
          applyDirectory();
          if (topicStart.model) {
            const pin: ModelPin = {
              model: topicStart.model, source: 'card', setBy: operatorOpenId!, setAt: new Date().toISOString(),
            };
            ds.session.modelPin = markRoutePin(ds.session, retainPinEffort(pin, prior.modelPin, effectiveCliId));
          }
          sessionStore.updateSession(ds.session, writeOptions);
          saved = true;
          accepted = launch();
          if (!accepted) return { kind: 'not_started' as const };
        } finally {
          if (!accepted) {
            ds.pendingFollowUpInput = priorPendingFollowUpInput;
            ds.workingDir = prior.runtimeDir;
            ds.session.workingDir = prior.workingDir;
            ds.session.workingDirSource = prior.workingDirSource;
            ds.session.riffRepoDirs = prior.riffRepoDirs;
            ds.session.modelPin = prior.modelPin;
            if (saved) sessionStore.updateSession(ds.session, writeOptions);
          }
        }
      }
      initialUserTurnAccepted = true;
      ds.pendingRepo = false;
      // A queued activation owns the route through its adapter-level ACK. Every
      // buffer below was synchronously folded into prompt N and is safe to clear;
      // later inbounds observe this gate and enter the separate exact staged FIFO.
      ds.initialStartPending = ds.session.queuedActivationPending === true;
      publishAttentionPatch(ds);
      // Durable, one-shot: the CLI is up but has never received a real user turn.
      // Bare `/repo` idle-booted above (empty prompt, no turn); mark the session
      // so the user's NEXT real message becomes the new-topic first turn.
      if (emptyStart) markInitialUserTurnPending(ds);
      ds.pendingPrompt = undefined;
      ds.pendingPromptEnqueuedAt = undefined;
      ds.pendingCodexAppText = undefined;
      ds.pendingAcceptedInput = undefined;
      ds.pendingCodexAppApplicationContext = undefined;
      ds.pendingCodexAppMessageContext = undefined;
      ds.pendingChatContext = undefined;
      ds.pendingGroupJoinContext = undefined;
      ds.pendingTrustedCaller = undefined;
      ds.pendingAttachments = undefined;
      ds.pendingAttachmentRefusals = undefined;
      ds.pendingInlineMention = undefined;
      ds.pendingMentions = undefined;
      ds.pendingSubstituteTrigger = undefined;
      ds.pendingSender = undefined;
      ds.pendingFollowUps = undefined;
      ds.pendingFollowUpTurnId = undefined;
      ds.pendingFollowUpTurnIds = undefined;
      ds.pendingCodexAppFollowUps = undefined;
      ds.pendingCodexAppFollowUpContexts = undefined;
      ds.pendingCodexAppFollowUpGateAccepted = undefined;
      ds.pendingTurnId = undefined;
      return { kind: 'started' as const };
      });
      if (started.kind === 'cancelled') {
        const cardToWithdraw = cardMessageId ?? ds.repoCardMessageId;
        markRepoCardConsumed(ds, cardToWithdraw);
        ds.repoCardMessageId = undefined;
        ds.workingDirRecovery = undefined;
        if (started.cancelledTurnId) {
          try {
            const { settleTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
            await settleTurnReplyPreparationStage(
              ds,
              started.cancelledTurnId,
              rootId,
              t('cmd.stop.stopped', undefined, locTarget),
              { phase: 'cancelled', existingOnly: true },
            );
          } catch { /* best-effort card settle */ }
        }
        deferRepoCardWithdraw(larkAppId, cardToWithdraw);
        logger.info(`[${tag(ds)}] Pending opening cancelled before CLI start${started.promotedForked ? '; promoted queued follow-up' : ' (session kept idle)'}`);
        return started.promotedForked === true;
      }
      if (started.kind !== 'started') return false;
      // Invalidate synchronously at the successful commit boundary. Card
      // withdrawal and confirmation are best effort and may await/fail;
      // neither may leave a replayable mutation capability behind.
      const cardToWithdraw = cardMessageId ?? ds.repoCardMessageId;
      markRepoCardConsumed(ds, cardToWithdraw);
      ds.repoCardMessageId = undefined;
      ds.workingDirRecovery = undefined;
      // Keep the pending-selection claim until the confirmation attempt
      // settles. This prevents a second picker action from reinterpreting the
      // freshly-started session as a mid-session repository switch.
      try {
        if (!opts?.suppressConfirmReply) {
          const confirmation = topicStart
            ? t('card.topic_start.confirmed', {
                name: dirLabel,
                modelChoice: topicStart.model
                  ? t('card.topic_start.confirmed_model', { model: topicStart.model }, locTarget)
                  : topicStart.rawModelCommand
                    ? t('card.topic_start.raw_model', undefined, locTarget)
                    : topicStartInheritedModelLabel(ds.session.modelPin?.model, locTarget),
              }, locTarget)
            : t('cmd.repo.selected_in_pending', { name: dirLabel }, locTarget);
          await sessionReply(
            rootId,
            scrubRepoText(confirmation),
            undefined,
            fallbackTurnId(ds, undefined),
          );
        } else if (opts.confirmReplyText) {
          await sessionReply(
            rootId,
            scrubRepoText(opts.confirmReplyText),
            undefined,
            fallbackTurnId(ds, undefined),
          );
        }
      } catch (err) {
        logger.warn(
          `[${tag(ds)}] Confirm reply after pending repo commit failed: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Withdrawal is deliberately detached so the card callback can ACK
      // before Lark observes that the source message disappeared.
      deferRepoCardWithdraw(larkAppId, cardToWithdraw);
      logger.info(`[${tag(ds)}] Repo selected: ${dirPath}, spawning CLI`);
      return true;
    } finally {
      if (claimedInitialUserTurn && !initialUserTurnAccepted) releaseInitialUserTurn(ds);
      ds.pendingRepoCommitInFlight = false;
    }
  } else {
    // Mid-session repo switch — close old session, start fresh.
    // ZMX close is identity/generation verified and may refuse. Prove teardown
    // before mutating any old-session state; on refusal the current session and
    // card remain fully retryable. (The in-lock closeWorkerPoolSession below
    // repeats teardown close-wins; this pre-guard fail-closes on transfer.)
    try {
      teardownAuthoritativePersistentBackingBeforeClose(ds);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn(`[${tag(ds)}] Repo switch refused because backing teardown was not proven: ${reason}`);
      try {
        await sessionReply(rootId, scrubRepoText(t('cmd.repo.switch_close_failed', { error: reason }, locTarget)));
      } catch (replyErr) {
        logger.warn(`[${tag(ds)}] Repo-switch teardown failure reply failed: ${replyErr instanceof Error ? replyErr.message : replyErr}`);
      }
      return false;
    }

    // Safety net (mirrors the `/repo` text-command path): build the same
    // "session closed" card `/close` emits BEFORE displacing the old session
    // (it reads the live session's identity off `ds`). The new session reuses
    // this anchor, so the old context would otherwise vanish without a trace
    // (relay/adopt/resume all hit `anchor_occupied`). The card keeps it
    // visible and carries the terminal `claude --resume` command.
    //
    // The new cwd is NOT written onto the old session here — it would pollute
    // the displaced session's stored workingDir (and the closed card), so
    // `claude --resume` later would reopen the old context in the new repo's
    // cwd. The new repo is pinned onto the fresh session below instead.
    const targetSessionId = ds.session.sessionId;
    const switched = await withBotTurnMutation(ds.larkAppId, async () => {
      const candidate = [...activeSessions.values()].find(
        candidate => candidate.session.sessionId === targetSessionId,
      );
      if (!candidate || candidate !== ds || candidate.session.status !== 'active') {
        return { ok: false as const, error: 'session_replaced' as const };
      }
      const key = activeSessionKey(candidate);
      return withActiveSessionKeyLock(activeSessions, key, async () => {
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
        const closedCard = await buildClosedSessionCardAsync(current, locTarget);
        // Preserve the old card in memory before durable close clears its old
        // frozen-card file; it is re-keyed under the replacement session below.
        parkStreamCard(current);
        const oldSession = current.session;
        const closeResult = await closeWorkerPoolSession(targetSessionId);
        // A refused close (remote cancellation unproven) leaves the row ACTIVE on
        // purpose. Deleting the owner anyway would strand an active row with no
        // owner — a ghost — while the remote session keeps running and holding the
        // injected credential. Abort the switch instead. (Same guard as the text
        // /repo path in command-handler.)
        if (!closeResult.ok) {
          return { ok: false as const, error: 'close_refused' as const };
        }
        if (closeResult.outcome === 'closed_with_residual') {
          // Same rule as the text /repo path: picking a directory is not consent
          // to leave a remote session running, so stop instead of spawning a
          // replacement on top of it.
          return {
            ok: false as const,
            error: 'close_residual' as const,
            residual: closeResult.residual,
          };
        }
        if (activeSessions.get(key) === current) activeSessions.delete(key);
        if (activeSessions.has(key)) {
          return { ok: false as const, error: 'session_replaced' as const };
        }
        const cardToWithdraw = cardMessageId ?? current.repoCardMessageId;
        markRepoCardConsumed(current, cardToWithdraw);
        current.repoCardMessageId = undefined;

        const predecessorRevision = current.session.sessionRuntimeContract?.session.revision ?? 0;
        const session = sessionStore.createSession(
          current.chatId,
          current.scope === 'chat' ? oldSession.rootMessageId : rootId,
          dirLabel,
          current.chatType,
          current.scope,
          { source: 'ordinary-feishu', replaces: oldSession },
        );
        current.session = session;
        current.lastUserPrompt = undefined;
        current.lastCliInput = undefined;
        current.lastCliInputTurnId = undefined;
        current.workingDir = dirPath;
        bindSessionWorkingDir(session, dirPath);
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
        session.riffRepoDirs = opts?.riffRepoDirs;
        sessionStore.updateSession(session);
        current.hasHistory = false;
        if (current.frozenCards && current.frozenCards.size > 0) {
          saveFrozenCards(session.sessionId, current.frozenCards);
        }
        current.streamCardId = undefined;
        current.streamCardNonce = undefined;
        rehomeReplyTargetState(current);
        current.streamCardPending = undefined;
        current.streamCardPendingTurnId = undefined;
        current.lastScreenContent = undefined;
        current.lastScreenStatus = undefined;
        activeSessions.set(key, current);
        forkWorker(current, '', false);
        // Brand-new CLI in a brand-new session record: the next real business
        // message is its new-topic first turn (same invariant as the pending path).
        markInitialUserTurnPending(current);
        return { ok: true as const, current, closedCard, cardToWithdraw };
      });
    });
    if (!switched.ok) {
      if (switched.error === 'dispatch_pending') {
        await sessionReply(
          rootId,
          switched.message ?? sessionMutationBlockedMessage(ds, 'switch_repo'),
        );
      } else if (switched.error === 'close_residual') {
        const legacyTMates = switched.residual?.reason === LEGACY_TMATES_RESIDUAL_REASON;
        if (legacyTMates) {
          const content = '⚠️ 原会话已在本地关闭，聊天记录保留。\n'
            + `⚠️ ${closeResidualClause(switched.residual)}\n`
            + '**未创建新会话** —— 请先处理遗留的 TMates 远端任务，再重新切换仓库。';
          const appId = ds.larkAppId;
          const ownerOpenId = ds.session.ownerOpenId ?? getOwnerOpenId(appId) ?? getConfiguredOwnerOpenId(appId);
          await deliverLegacyTMatesNoticeWithFallback({
            primary: () => sessionReply(rootId, content),
            fallback: () => ownerOpenId ? sendUserMessage(appId, ownerOpenId, content, 'text') : Promise.resolve(''),
            acknowledge: () => sessionStore.clearLegacyTMatesRetirementNotice(ds.session.sessionId, {
              remoteTaskIds: legacyTMatesResidualTaskIds(switched.residual),
            }),
            onError: error => logger.warn(
              `[${tag(ds)}] legacy TMates repo-switch delivery/ack issue: `
              + `${error instanceof Error ? error.message : String(error)}`,
            ),
          });
          // Reconcile even after delivery: the ack write may have failed, or
          // another surface may already have retired the pending notice.
          scheduleLegacyTMatesRetirementRetry(ds.session.sessionId);
        } else {
          await sessionReply(
            rootId,
            closeResidualIsLocal(switched.residual)
              ? '⚠️ 原会话已在本地关闭、远端会话已取消，但**本机可能残留带凭证的子进程未确认终止**'
                + `（${describeCloseResidual(switched.residual)}），请人工核查该主机进程。\n`
                + '**未创建新会话** —— 请先确认该子进程已终止，再重新切换仓库。'
              : '⚠️ 原会话已在本地关闭，但它的远端会话未能取消（控制面无法验证），'
                + `需要人工清理：\`${switched.residual.taskId}\`。\n`
                + '**未创建新会话** —— 请先处理遗留的远端会话，再重新切换仓库。',
          );
        }
      } else if (switched.error === 'close_refused') {
        // Without this the user taps the card and gets nothing back, while the old
        // session is still active and its remote session still running.
        await sessionReply(
          rootId,
          '⚠️ 无法切换仓库：原会话的远端会话未能确认取消，已保留原会话以便重试。请稍后重试。',
        );
      }
      return false;
    }
    await deliverEphemeralOrReply(
      switched.current,
      operatorOpenId,
      switched.closedCard,
      'interactive',
      // The ephemeral attempt above is private to the operator; the visible
      // fallback (topic groups / ephemeral unsupported) must be redacted.
      () => sessionReply(rootId, scrubRepoCard(switched.closedCard), 'interactive'),
    );
    if (!opts?.suppressConfirmReply) {
      try {
        await sessionReply(rootId, t('cmd.repo.switched_to', { name: dirLabel }, locTarget));
      } catch (e) {
        logger.warn(`[${tag(ds)}] Confirm reply after mid-session repo switch failed: ${e instanceof Error ? e.message : e}`);
      }
    }
    // Return the callback ACK before recalling the card. Lark can keep the
    // delete request pending; awaiting it here stalls the card action and lets
    // the client retry an otherwise successful repository switch.
    deferRepoCardWithdraw(larkAppId, switched.cardToWithdraw);
    logger.info(`[${tag(switched.current)}] Repo switched to ${dirPath}, new session created`);
  }

  return true;
}

/**
 * 仅默认目录 + auto-worktree 的**异步**提交：`ds` 必须已注册进 activeSessions 且处于
 * `pendingRepo` 挂起态（prompt 已 buffer，入站路由不会去抢 fork——见 daemon.ts pendingRepo
 * 分支），本函数在**关键路径之外**（调用方 `void` 掉、立即返回）跑：
 *   1) 在 `baseDir` 建独立 worktree（非 git / 失败 → 回退 baseDir，均经 `notify` 发提示；
 *      但**本地 oncall 文件沙盒生效时 fail-closed**：抛 {@link AutoWorktreeFailClosedError}，
 *      本函数拒绝在真实默认目录启动、关闭挂起会话并提示用户——oncall 把 workingDir 读写直绑
 *      真实目录，回退等于让 Agent 写入污染真实项目；scratch（COW）与远端后端不受影响、照常回退）
 *   2) 用与「选仓库卡」完全相同的 {@link commitRepoSelection} 提交该目录并 fork——复用其
 *      prompt 重建（会 fold 进等待期间 buffer 的后续消息）、代际守卫、僵尸防护。
 *
 * 这样避免了把 git fetch（可长达 30s）同步塞进 spawn/fork 链路的三宗罪：放大重复 spawn
 * 竞态、worker=null 期间被路由在**基目录**抢 fork、阻塞 dashboard/webhook 响应。
 *
 * 永不抛出：worktree 失败已在内部回退或 fail-closed 收尾；commitRepoSelection 异常被兜底
 * log（会话仍留在 pendingRepo，用户可 /repo 自救），绝不让 unhandled rejection 掀掉 daemon。
 */
export async function runAutoWorktreeCommit(deps: {
  ds: DaemonSession;
  anchor: string;
  larkAppId: string;
  baseDir: string;
  title?: string;
  prompt?: string;
  operatorOpenId?: string;
  activeSessions: Map<string, DaemonSession>;
  notify: (message: string) => Promise<unknown> | void;
  force?: boolean;
  worktreePath?: string;
  branch?: string;
  reuseExisting?: boolean;
  /** Relative directory inside a newly-created worktree to preserve as cwd. */
  targetSubdir?: string;
  prepareTurn?: (ds: DaemonSession, turnId: string) => Promise<void> | undefined;
}): Promise<void> {
  const { ds, anchor, larkAppId, baseDir, title, prompt, operatorOpenId, activeSessions, notify, prepareTurn, force, worktreePath, branch, reuseExisting, targetSubdir } = deps;
  ds.worktreeCreating = true;
  // #4961: decide the audience privacy posture ONCE for this commit. Group/topic
  // chats are public regardless of the operator; a private chat keeps raw
  // diagnostics only for a strict allowlist admin. The switch off → false and
  // every notice keeps its historical wording. The scrub wrapper is the final
  // boundary for notices composed in this function (fail-closed / force
  // failure); the service additionally picks path-free templates.
  const redactPaths = worktreeNoticeRedacted(larkAppId, ds.chatType, operatorOpenId);
  const scrubForAudience = (message: string, ...literalPaths: Array<string | undefined>): string =>
    redactPaths ? scrubWorktreeNoticeText(larkAppId, message, baseDir, undefined, literalPaths) : message;
  const notifyForAudience = async (message: string, ...literalPaths: Array<string | undefined>): Promise<unknown> =>
    notify(scrubForAudience(message, ...literalPaths));
  const preparationTurnId = ds.pendingTurnId ?? ds.session.pendingRepoSetup?.turnId;
  // Display-only: if this auto-worktree was restored after a daemon restart
  // following Stop, capture the cancelled opening's card turnId solely to
  // terminalize its existing preparation card as `cancelled` (`existingOnly`).
  const cancelledPreparationCardTurnId = persistedCancelledCardTurnId(ds.session);
  const publishPreparationStage = async (
    stage: 'worktree_preparing' | 'session_starting',
    targetTurnId: string | undefined = preparationTurnId,
  ): Promise<boolean> => {
    if (!targetTurnId) return false;
    try {
      const { updateTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
      return await updateTurnReplyPreparationStage(ds, targetTurnId, stage, anchor);
    } catch {
      return false; // preparation visuals never block session startup
    }
  };
  // Freeze the worker's sandbox decision on the session BEFORE the first
  // git/notice await: the fail-closed gate below and the later fork must consume
  // ONE snapshot. A dashboard `PUT /api/bot-sandbox` toggle landing during the
  // up-to-30s build would otherwise make the gate degrade on the OLD value
  // (fallback to the real default dir) while the fork adopts the NEW one and
  // engages the local sandbox there — the write-escape the gate exists to
  // prevent. Re-reading live config only after the fallback would still leave
  // the recheck→fork await window, so the decision is frozen once, here.
  try {
    freezeSessionSandboxDecision(ds, getBot(ds.larkAppId).config);
  } catch (e) {
    // Bot deregistered between pending creation and here: the gate and the fork
    // fail independently on getBot, so a missed freeze can't open the window.
    logger.warn(`[${tag(ds)}] sandbox decision freeze skipped (bot unavailable): ${e instanceof Error ? e.message : e}`);
  }
  // Surface the pending row NOW (all three callers funnel through here, so this is
  // the single place that guarantees the session is visible on SSE-only dashboards
  // during the up-to-30s build) — commitRepoSelection's forkWorker is what would
  // otherwise emit session.spawned, far too late.
  announcePendingRepoSession(ds);
  // Hoisted so the fail-closed catch can terminalize the stage card it created.
  let worktreeStageVisible = false;
  try {
    if (!preparationTurnId && cancelledPreparationCardTurnId) {
      // This is an old display card, not the worktree/execution owner. Let the
      // restored worktree and any successor proceed while its PATCH retries.
      void (async () => {
        try {
          const { settleTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
          await settleTurnReplyPreparationStage(
            ds,
            cancelledPreparationCardTurnId,
            anchor,
            t('cmd.stop.stopped', undefined, localeForBot(larkAppId)),
            { phase: 'cancelled', existingOnly: true },
          );
        } catch { /* best-effort card settle */ }
      })();
    }
    const { maybeCreateDefaultWorktree } = await import('../../services/default-worktree.js');
    // The worktree stage is the unified-card replacement for the ordinary
    // "creating worktree" notice, so the explicit notify=false opt-out must
    // suppress it too; the session_starting stage still belongs to the turn card.
    const worktreeNotifyEnabled = (() => {
      try { return getBot(larkAppId).config.defaultWorkingDirAutoWorktreeNotify !== false; }
      catch { return true; }
    })();
    worktreeStageVisible = worktreeNotifyEnabled
      ? await publishPreparationStage('worktree_preparing')
      : false;
    let committedUnderTargetLock = false;
    const commitCreated = async (creation: { path: string }) => {
      if (!ds.pendingRepo) return;
      const targetDir = targetSubdir ? join(creation.path, targetSubdir) : creation.path;
      if (targetSubdir && !existsSync(targetDir)) {
        throw new Error(`worktree 中不存在原工作目录对应的子目录：${targetSubdir}`);
      }
      committedUnderTargetLock = await runDetachedBotTurnAdmission(larkAppId, () => commitRepoSelection(
        {
          ds, rootId: anchor, larkAppId, operatorOpenId, activeSessions,
          sessionReply: async () => '', prepareTurn,
        },
        targetDir,
        pathBasename(targetDir),
        { suppressConfirmReply: true },
      ));
    };
    const wt = await maybeCreateDefaultWorktree(larkAppId, baseDir, {
      isBotDefaultDir: true, title, prompt, locale: localeForBot(larkAppId), notify: notifyForAudience, force, worktreePath, branch, reuseExisting,
      redactPaths,
      suppressCreatingNotice: worktreeStageVisible,
      suppressFailureNotice: worktreeStageVisible,
      ...(reuseExisting && worktreePath ? { commitCreated } : {}),
      // The gate consumes the session's FROZEN decision (recorded above before
      // any await), never live bot config — see freezeSessionSandboxDecision.
      sandboxSnapshot: {
        sandbox: ds.session.sandbox,
        cliId: ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId,
        backendType: ds.session.backendType,
      },
    });
    // The pendingRepo placeholder can legitimately be consumed WHILE this
    // up-to-30s build runs — e.g. the Codex-notifier「继续处理」callback adopts
    // the same DM session and clears pendingRepo before we get here. If we now
    // funneled into commitRepoSelection, its mid-session branch would kill the
    // freshly-adopted worker and replace it with a botmux-owned worktree
    // session. Bail on the late result instead: the takeover already owns the
    // session. (commitRepoSelection also re-checks pendingRepo under its claim,
    // but that check runs after an await — fence here before any mutation.)
    if (committedUnderTargetLock) return;
    if (!ds.pendingRepo) {
      logger.info(`[${tag(ds)}] auto-worktree completion ignored — pendingRepo already consumed (session taken over)`);
      return;
    }
    const currentOpeningTurnId = pendingOpeningTurnId(ds);
    if (currentOpeningTurnId && hasBufferedPendingOpening(ds) && !isPendingOpeningCancelled(ds, currentOpeningTurnId)) {
      await publishPreparationStage('session_starting', currentOpeningTurnId);
    }
    // Commit even on fallback (wt.dir === baseDir) — the session must still start.
    // commitRepoSelection has its own /close + generation guards and, for a
    // pendingRepo session, folds any messages buffered during creation (pendingPrompt
    // + pendingFollowUps) into the first turn. suppressConfirmReply: the worktree
    // helper already posted the '已创建/回退' line, so skip the '已选择' confirmation.
    // The worktree build is intentionally detached from its caller's inbound
    // admission. Re-enter with a fresh lease at the delayed commit/fork edge;
    // the outer lease may have ended minutes ago and must not authorize this
    // descendant across a bot-wide config mutation.
    const targetDir = targetSubdir ? join(wt.dir, targetSubdir) : wt.dir;
    if (targetSubdir && !existsSync(targetDir)) {
      throw new Error(`worktree 中不存在原工作目录对应的子目录：${targetSubdir}`);
    }
    if (wt.dir === baseDir) {
      // The gate DEGRADED to the real default dir. Freeze that verdict on the
      // session (persisted, before the fork) so the worker can only strengthen
      // it: a spawn that resolves to the local oncall sandbox in this dir is
      // refused (autoWorktreeFallbackSandboxError) instead of binding the real
      // project read-write — e.g. a mojo remote proof voided mid-build.
      ds.session.autoWorktreeFallbackDir = baseDir;
      sessionStore.updateSession(ds.session);
    }
    await runDetachedBotTurnAdmission(larkAppId, () => commitRepoSelection(
      {
        ds, rootId: anchor, larkAppId, operatorOpenId, activeSessions,
        // Never reached under suppressConfirmReply for a pendingRepo session.
        sessionReply: async () => '',
        prepareTurn,
      },
      targetDir,
      pathBasename(targetDir),
      { suppressConfirmReply: true },
    ));
  } catch (e) {
    if (e instanceof AutoWorktreeFailClosedError) {
      // Fail-closed: the spawn would run under the LOCAL oncall file sandbox
      // and the auto-worktree could not be created. Starting in the real
      // default dir would let the agent's writes land in the real project
      // (oncall binds workingDir read-write to the host — a sandbox escape), so
      // the session is refused, not degraded.
      // Close the never-started pending session and tell the user how to fix.
      //
      // Same mid-build takeover guard as the success path below: a notifier
      // adoption (etc.) can consume pendingRepo WHILE the up-to-30s build runs
      // and start its own live session. Closing here would kill that freshly
      // adopted session, so bail without touching it.
      if (!ds.pendingRepo) {
        logger.info(`[${tag(ds)}] auto-worktree fail-closed ignored — pendingRepo already consumed (session taken over): ${e.reason}`);
        return;
      }
      // If a pre-admission stop mark arrived just before worktree creation
      // rejected, commit it first so cancelledOnly reflects the user's stop.
      if (ds.pendingOpeningStop && !ds.pendingOpeningStop.committed && isPendingOpeningCancelled(ds, preparationTurnId)) {
        commitPendingOpeningCancellation(ds, preparationTurnId ? { expectedTurnId: preparationTurnId } : undefined);
      }
      const restoredCancelledAutoWorktree = !preparationTurnId
        && ds.session.pendingRepoSetup?.mode === 'auto_worktree'
        && (ds.session.cancelledActivationTurnIds?.length ?? 0) > 0;
      const cancelledPreparation = isPendingOpeningCancelled(ds, preparationTurnId)
        || restoredCancelledAutoWorktree;
      const hasRecoverableFailClosedWork = (): boolean => hasBufferedPendingOpening(ds)
        || ds.session.queuedActivationPending === true
        || hasPendingQueuedActivationTail(ds.session);
      const cancelledOnly = cancelledPreparation && !hasRecoverableFailClosedWork();
      const locale = localeForBot(larkAppId);
      const stage = t(`worktree.failure_stage.${e.stage ?? 'unknown'}`, undefined, locale);
      const cause = e.cause ?? 'sandbox';
      const errorSummary = e.stderrSummary || e.reason;
      const failureMessage = cause === 'bot_config'
        ? t('worktree.auto_fail_closed_policy', { stage, error: errorSummary }, locale)
        : cause === 'unknown'
          ? t('worktree.auto_fail_closed_unknown', { stage, error: errorSummary }, locale)
          : redactPaths
            ? t('worktree.auto_fail_closed_safe', { error: e.reason }, locale)
            : t('worktree.auto_fail_closed', { dir: baseDir, error: e.reason }, locale);
      logger.warn(`[${tag(ds)}] auto-worktree fail-closed (${e.cause}, stage=${e.stage}, reason=${e.reasonCode}, session refused): ${e.reason}`);
      const failClosedCancelledCardTurnId = (worktreeStageVisible && preparationTurnId)
        ? preparationTurnId
        : cancelledPreparationCardTurnId;
      if (cancelledPreparation && failClosedCancelledCardTurnId) {
        try {
          const { settleTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
          await settleTurnReplyPreparationStage(
            ds,
            failClosedCancelledCardTurnId,
            anchor,
            t('cmd.stop.stopped', undefined, localeForBot(larkAppId)),
            { phase: 'cancelled', existingOnly: true },
          );
        } catch { /* best-effort card settle */ }
      }
      if (!cancelledOnly) {
        try {
          // If the preparing card was published, terminalize THAT card with the
          // refusal (one message) instead of leaving it stuck on "preparing" and
          // posting a second text notice. Fall back to the text notice when no
          // card is visible or the terminal PATCH fails.
          let cardSettled = false;
          if (worktreeStageVisible && preparationTurnId && !isPendingOpeningCancelled(ds, preparationTurnId)) {
            try {
              const { settleTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
              const safeMessage = scrubForAudience(failureMessage, baseDir, ...attachedWorktreePaths(e));
              cardSettled = await settleTurnReplyPreparationStage(ds, preparationTurnId, anchor, safeMessage, {
                owns: () => ds.pendingRepo === true,
              });
            } catch { cardSettled = false; }
          }
          if (!cardSettled && ds.pendingRepo) {
            await notifyForAudience(failureMessage, baseDir, ...attachedWorktreePaths(e));
          }
        } catch { /* notices are best-effort — never mask the refusal */ }
      }
      // Re-check AFTER the await: the pendingRepo guard above only proves we
      // owned the session when the notice STARTED. A notifier adoption (etc.)
      // can consume pendingRepo WHILE the network notice is in flight and start
      // its own live session on this same ds. The cleanup below is synchronous,
      // so this recheck makes refusal+cleanup atomic with respect to that
      // takeover — otherwise we would delete the freshly-adopted session from
      // activeSessions and mark its durable record closed, orphaning the
      // adopted worker (the exact race the preceding guard exists to prevent).
      if (!ds.pendingRepo) {
        logger.info(`[${tag(ds)}] auto-worktree fail-closed cleanup skipped — pendingRepo consumed during notice (session taken over): ${e.reason}`);
        return;
      }
      if ((isPendingOpeningCancelled(ds, preparationTurnId) || restoredCancelledAutoWorktree)
        && hasRecoverableFailClosedWork()) {
        // A replacement, promoted journal, or queued successor exists (either
        // before the refusal or arriving while settling M1's card). Never close
        // that newer durable work with M1's cleanup, and always show the user
        // how to recover with /repo since no picker card exists.
        try {
          if (cancelledOnly) {
            await notifyForAudience(failureMessage, baseDir, ...attachedWorktreePaths(e));
          }
          await notifyForAudience(t('daemon.choose_repo_no_card', undefined, locale));
        } catch { /* notices are best-effort */ }
        if (!ds.pendingRepo) return;
        if (hasRecoverableFailClosedWork()) return;
      }
      ds.pendingRepo = false;
      ds.pendingRepoCommitInFlight = false;
      transferPendingOpeningStopReceipt(ds);
      const key = activeSessionKey(ds);
      if (activeSessions.get(key) === ds) activeSessions.delete(key);
      try { sessionStore.closeSession(ds.session.sessionId); } catch { /* already closed */ }
      publishClosedSessionPatch(
        ds.session.sessionId,
        ds.session.closedAt ? Date.parse(ds.session.closedAt) : undefined,
      );
      return;
    }
    if (ds.pendingOpeningStop && !ds.pendingOpeningStop.committed && isPendingOpeningCancelled(ds, preparationTurnId)) {
      commitPendingOpeningCancellation(ds, preparationTurnId ? { expectedTurnId: preparationTurnId } : undefined);
    }
    const restoredCancelledAutoWorktree = !preparationTurnId
      && ds.session.pendingRepoSetup?.mode === 'auto_worktree'
      && (ds.session.cancelledActivationTurnIds?.length ?? 0) > 0;
    const cancelledPreparation = isPendingOpeningCancelled(ds, preparationTurnId)
      || restoredCancelledAutoWorktree;
    const hasRecoverableWork = (): boolean => hasBufferedPendingOpening(ds)
      || ds.session.queuedActivationPending === true
      || hasPendingQueuedActivationTail(ds.session);
    const cancelledOnly = cancelledPreparation && !hasRecoverableWork();
    // No recovery fork here: forking with an empty prompt would DROP the buffered
    // first turn (pendingPrompt lives only in-memory, not the message queue). Leave
    // the session pending and give the user explicit command-based recovery even
    // when the forced /tw flow never had a repo picker card.
    const error = e instanceof Error ? e.message : String(e);
    logger.error(`[${tag(ds)}] auto-worktree commit failed (session recoverable on next message): ${error}`);
    const genericCancelledCardTurnId = (worktreeStageVisible && preparationTurnId)
      ? preparationTurnId
      : cancelledPreparationCardTurnId;
    if (cancelledOnly && ds.pendingRepo) {
      if (genericCancelledCardTurnId) {
        try {
          const { settleTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
          await settleTurnReplyPreparationStage(
            ds,
            genericCancelledCardTurnId,
            anchor,
            t('cmd.stop.stopped', undefined, localeForBot(larkAppId)),
            { phase: 'cancelled', existingOnly: true },
          );
        } catch { /* best-effort card settle */ }
      }
      if (!ds.pendingRepo) return;
      if (hasRecoverableWork()) {
        // A replacement opening or follow-up arrived while settling the old card.
        // Leave pendingRepo intact and surface the worktree error cleanly.
      } else {
        ds.pendingRepo = false;
        ds.pendingRepoCommitInFlight = false;
        transferPendingOpeningStopReceipt(ds);
        if (force) {
          const key = activeSessionKey(ds);
          if (activeSessions.get(key) === ds) activeSessions.delete(key);
          try { sessionStore.closeSession(ds.session.sessionId); } catch { /* already closed */ }
          publishClosedSessionPatch(
            ds.session.sessionId,
            ds.session.closedAt ? Date.parse(ds.session.closedAt) : undefined,
          );
        } else {
          ds.initialStartPending = false;
          ds.session.queued = false;
          recordCancelledPreparationTurn(ds.session, genericCancelledCardTurnId);
          ds.session.pendingRepoSetup = undefined;
          markInitialUserTurnPending(ds);
          try { sessionStore.updateSession(ds.session); } catch { /* best-effort */ }
          publishAttentionPatch(ds);
        }
        return;
      }
    }
    const failureNotice = t('cmd.repo.worktree_failed', { error }, localeForBot(larkAppId));
    let preparationSettled = false;
    if (worktreeStageVisible && preparationTurnId && !isPendingOpeningCancelled(ds, preparationTurnId)) {
      try {
        // Forced /tw and commit failures use the SAME visible preparation card.
        // The session remains recoverable, so close the stale stage as ambiguous
        // rather than leaving "preparing" forever or blocking a later final.
        const { settleTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
        preparationSettled = await settleTurnReplyPreparationStage(
          ds,
          preparationTurnId,
          anchor,
          scrubForAudience(failureNotice, baseDir, ...attachedWorktreePaths(e)),
          { phase: 'ambiguous', owns: () => ds.pendingRepo === true },
        );
      } catch { preparationSettled = false; }
    } else if (cancelledPreparation && !cancelledOnly && genericCancelledCardTurnId && ds.pendingRepo) {
      try {
        const { settleTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
        await settleTurnReplyPreparationStage(
          ds,
          genericCancelledCardTurnId,
          anchor,
          t('cmd.stop.stopped', undefined, localeForBot(larkAppId)),
          { phase: 'cancelled', existingOnly: true },
        );
      } catch { /* best-effort card settle */ }
    }
    if ((force || (cancelledPreparation && hasRecoverableWork())) && ds.pendingRepo) {
      // 显式 worktree（`/tw` 或头部 `/repo wt`）失败，或默认 auto-worktree 在原开场取消后仍保留了
      // 替代/排队请求：会话停在 pendingRepo，而这条路径从没发过选仓卡，所以把错误与下一步说清楚
      // ——在话题内发 `/repo …` 选仓即可，消息已暂存。
      // （不提示「重发 /tw」：thread 入口不识别生命周期别名，那样发会被当普通输入暂存。）
      try {
        // Same known-path list as the fail-closed branch: baseDir (which may
        // contain spaces and appear verbatim in a raw git error) plus any paths
        // structurally attached to the error.
        if (!preparationSettled) {
          await notifyForAudience(
            failureNotice,
            baseDir, ...attachedWorktreePaths(e),
          );
        }
        await notifyForAudience(t('daemon.choose_repo_no_card', undefined, localeForBot(larkAppId)));
      } catch { /* best-effort */ }
    }
  } finally {
    ds.worktreeCreating = false;
  }
}

// ─── Main handler ─────────────────────────────────────────────────────────

/**
 * Drive a host-overload降压 sweep across daemons.
 *
 * Both modes fan out to EVERY online daemon and sum the affected counts. Each
 * daemon owns one bot-scoped session store and its own live workers, so neither
 * stopped sessions nor idle workers can be swept through a sibling daemon.
 *
 * Fail-closed on partial failure: if ANY discovered daemon doesn't ACK, throw —
 * the caller then rolls back the nonce (releaseOverloadNonce) so the owner can
 * retry, instead of burning the button on a card that reports「已清理 0」while
 * the daemon that actually held the zombies never ran. Both sweeps are
 * idempotent (an already-closed session leaves the stopped set; an already-
 * suspended worker leaves the idle set), so a retry only re-hits whatever
 * failed. Reporting a partial count as a completed action would resurrect the
 * exact "显示 0、实际没清" symptom this fix exists to kill — just triggered by
 * "the daemon holding the zombies failed" instead of "the first daemon had none".
 */
async function sweepHostOverload(mode: 'clean_stopped' | 'suspend_idle'): Promise<number> {
  const daemons = listOnlineDaemons();
  if (daemons.length === 0) throw new Error(`sweep ${mode}: no online daemon`);

  const postSweep = async (d: { ipcPort: number; larkAppId: string }): Promise<number | null> => {
    try {
      const res = await fetchDaemonIpc(d.ipcPort, '/api/host-overload/sweep', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const body: any = await res.json().catch(() => ({}));
      if (res.ok && body?.ok && typeof body.affected === 'number') return body.affected;
      logger.warn(`[overload-sweep] daemon ${d.larkAppId} returned ${res.status} ${JSON.stringify(body)}`);
      return null;
    } catch (err) {
      logger.warn(`[overload-sweep] daemon ${d.larkAppId} unreachable: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  // Fan out to all daemons and sum. Fail the whole action if ANY didn't ACK, so
  // the caller keeps the button retriable rather than reporting a partial sweep
  // as complete.
  const results = await Promise.all(daemons.map(postSweep));
  const failed = results.filter(n => n === null).length;
  if (failed > 0) {
    throw new Error(`sweep ${mode}: ${failed}/${daemons.length} daemon(s) did not ack — retriable`);
  }
  return results.reduce((sum: number, n) => sum + (n ?? 0), 0);
}

/**
 * Machine-wide counts for the overload alert preview. Each daemon reports its
 * bot-scoped stopped sessions and its own live workers, so both fields must be
 * summed. Best-effort: an unreachable daemon just contributes 0.
 */
export async function countHostOverload(): Promise<{ stopped: number; idle: number }> {
  const daemons = listOnlineDaemons();
  let stopped = 0;
  let idle = 0;
  await Promise.all(daemons.map(async (d) => {
    try {
      const res = await fetchDaemonIpc(d.ipcPort, '/api/host-overload/counts', { method: 'GET' });
      const body: any = await res.json().catch(() => ({}));
      if (res.ok && body?.ok) {
        if (typeof body.stopped === 'number') stopped += body.stopped;
        if (typeof body.idle === 'number') idle += body.idle;
      }
    } catch { /* unreachable daemon contributes 0 */ }
  }));
  return { stopped, idle };
}

/** Resolve a card's actual visible placement from Lark, not action.value
 * (which is round-tripped client data and therefore untrusted). */
async function cardReplyOptions(
  larkAppId: string | undefined,
  cardMessageId: string | undefined,
  expectedChatId: string,
): Promise<WorkerSessionReplyOptions | undefined> {
  if (!larkAppId || !cardMessageId) return undefined;
  try {
    const detail = await getMessageDetail(larkAppId, cardMessageId);
    const item = detail?.items?.[0];
    if (!item || item.chat_id !== expectedChatId) return undefined;
    return item.thread_id
      ? { replyTarget: { mode: 'thread', rootMessageId: cardMessageId } }
      : { replyTarget: { mode: 'plain', chatId: item.chat_id } };
  } catch (err) {
    logger.debug(`card reply-placement probe failed; preserving legacy route: ${err}`);
    return undefined;
  }
}

// ── Reply-card overflow action menu (reply_card_menu) helpers ──────────────

type SessionReplyFn = (rid: string, content: string, msgType?: string, turnId?: string) => Promise<string>;

function replyMenuBinding(ds: DaemonSession, rootId: string): Record<string, string> {
  return {
    session_id: ds.session.sessionId,
    root_id: rootId,
    lark_app_id: ds.larkAppId,
    chat_id: ds.chatId,
  };
}

function menuNoticeCard(markdown: string): string {
  return JSON.stringify({
    config: { wide_screen_mode: true },
    elements: [{ tag: 'markdown', content: markdown }],
  });
}

function privateTerminalCardUrl(ds: DaemonSession, native: ReturnType<typeof nativeSessionWebLink>): string | undefined {
  if (native) return native.ok && sendableCardLink(native.url, ds.larkAppId) ? native.url : undefined;
  if (ds.riffAccessUrl || (ds.workerPort && ds.workerToken)) return buildTerminalUrl(ds, { write: true });
  return undefined;
}

/** Privately deliver a writable-terminal link card for the session.
 *  Returns true when the link card was handed off (caller may show a toast). */
/** 'write-sent': private write-link card delivered (toast).
 *  'read-sent': read-only card delivered through normal/ephemeral channel.
 *  undefined: a notice card (unsupported / not ready) was delivered, no toast. */
async function deliverMenuTerminalLink(
  ds: DaemonSession,
  operatorOpenId: string,
  rootId: string,
  sessionReply: SessionReplyFn,
): Promise<'write-sent' | 'read-sent' | undefined> {
  const effectiveCliId = sessionCliId(ds);
  const loc = localeForBot(ds.larkAppId);
  const native = nativeSessionWebLink(ds);
  if (!native && !sessionSupportsWebTerminal(ds)) {
    const card = menuNoticeCard(t('card.action.terminal_unsupported', undefined, loc));
    await deliverEphemeralOrReply(ds, operatorOpenId, card, 'interactive', () => sessionReply(rootId, card, 'interactive'));
    return undefined;
  }
  // Bound-to-platform deployments: hand out the read-only front-door card the
  // same way the streaming card's "open web terminal" button does. The view
  // capability never grants input; an owner signed in via the platform is
  // upgraded to write server-side (resolveTerminalWrite), teammates/guests
  // stay read-only. The card still offers "get write link" as an explicit
  // fallback, which clicks through get_write_link and its own canOperate gate.
  // Riff sessions are excluded: their AIO Sandbox URL is only produced on the
  // write path (their read URL falls back to the local log-view terminal).
  if (!native && platformTerminalReadEntryActive() && !ds.riffAccessUrl) {
    const readUrl = readableTerminalUrlFor(ds);
    if (readUrl) {
      const cardJson = buildSessionCard(
        ds.session.sessionId,
        sessionAnchorId(ds),
        readUrl,
        ds.session.title || getCliDisplayName(effectiveCliId),
        effectiveCliId,
        false, // read-only shape: primary "open terminal" + "get write link" fallback
        cardAdoptMode(ds),
        loc,
        isLocalCliOpenReady(ds, { cliId: effectiveCliId }),
        sessionRuntimeDisplayName(ds),
        sessionCardSandboxMode(ds.session.sandbox, ds.reportedIdentityModel?.sandboxEngaged),
        ds.session.modelPin ? resolveSessionModelPinView(ds, getBot(ds.larkAppId).config) : undefined,
        sessionCloseBusyNow(ds),
        undefined,
        'direct-auxiliary',
      );
      // viewToken is read-only and already present on the in-chat streaming
      // card, so this card needs no private delivery; ephemeral just keeps it
      // quiet, with a threaded reply as fallback.
      await deliverEphemeralOrReply(ds, operatorOpenId, cardJson, 'interactive', () => sessionReply(rootId, cardJson, 'interactive'));
      return 'read-sent';
    }
  }
  const writeUrl = privateTerminalCardUrl(ds, native);
  if (writeUrl) {
    const cardJson = buildSessionCard(
      ds.session.sessionId,
      sessionAnchorId(ds),
      writeUrl,
      ds.session.title || getCliDisplayName(effectiveCliId),
      effectiveCliId,
      true,
      cardAdoptMode(ds),
      loc,
      isLocalCliOpenReady(ds, { cliId: effectiveCliId }),
      sessionRuntimeDisplayName(ds),
      sessionCardSandboxMode(ds.session.sandbox, ds.reportedIdentityModel?.sandboxEngaged),
      ds.session.modelPin ? resolveSessionModelPinView(ds, getBot(ds.larkAppId).config) : undefined,
      sessionCloseBusyNow(ds),
      'private',
    );
    void deliverWriteLinkCard(ds, operatorOpenId, cardJson);
    return 'write-sent';
  }
  const card = menuNoticeCard(t('card.action.terminal_not_ready', undefined, loc));
  await deliverEphemeralOrReply(ds, operatorOpenId, card, 'interactive', () => sessionReply(rootId, card, 'interactive'));
  return undefined;
}

function buildMenuCloseConfirmCard(ds: DaemonSession, rootId: string, loc: Locale): string {
  const adopt = isSharedAdoptSession(ds);
  const title = adopt
    ? t('card.reply_actions.disconnect_confirm_title', undefined, loc)
    : t('card.reply_actions.close_confirm_title', undefined, loc);
  const confirmLabel = adopt
    ? t('card.reply_actions.disconnect_confirm', undefined, loc)
    : t('card.reply_actions.close_confirm', undefined, loc);
  return JSON.stringify({
    config: { wide_screen_mode: true },
    elements: [
      {
        tag: 'markdown',
        content: `**${title}**\n\n${t('card.reply_actions.close_confirm_text', undefined, loc)}`,
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: confirmLabel },
            type: 'danger',
            value: { action: 'close', menu_reply_card: '1', ...replyMenuBinding(ds, rootId) },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: t('card.reply_actions.cancel', undefined, loc) },
            type: 'default',
            value: { action: 'reply_menu_cancel', ...replyMenuBinding(ds, rootId) },
          },
        ],
      },
    ],
  });
}


/** The suggestion echoed back as plain text: a text message would turn an
 * `<at …>` tag in it into a real mention. */
export function nextStepNoticeText(prompt: string): string {
  return prompt.replace(/<(\/?at\b)/gi, '＜$1');
}

function cardClickTurnToastKey(reason: string): string {
  switch (reason) {
    case 'invalid_prompt': return 'card.next_step.invalid_prompt';
    case 'stale_next_step': return 'card.next_step.stale';
    case 'expired': return 'card.click_turn.expired';
    case 'replayed': return 'card.click_turn.replayed';
    case 'no_identity': return 'card.click_turn.no_identity';
    case 'bot_or_app': return 'card.click_turn.bot_or_app';
    case 'blocked': return 'card.click_turn.blocked';
    case 'not_allowed': return 'card.click_turn.not_allowed';
    case 'cannot_operate': return 'card.click_turn.cannot_operate';
    case 'grant_blocked': return 'card.click_turn.grant_blocked';
    case 'session_not_found': return 'card.action.session_gone';
    case 'working_dir_mismatch': return 'card.click_turn.working_dir_mismatch';
    case 'working_dir_required': return 'card.click_turn.working_dir_required';
    case 'working_dir_missing': return 'card.click_turn.working_dir_missing';
    case 'chat_type_mismatch': return 'card.click_turn.chat_type_mismatch';
    case 'delivery_failed': return 'card.click_turn.delivery_failed';
    case 'chat_mismatch': return 'card.click_turn.chat_mismatch';
    case 'quota_denied': return 'card.click_turn.quota_denied';
    case 'handled': return 'card.click_turn.handled';
    case 'principal_lane': return 'card.click_turn.principal_lane';
    case 'cross_principal': return 'card.click_turn.cross_principal';
    case 'owner_session': return 'card.click_turn.owner_session';
    case 'assistant_group': return 'card.click_turn.assistant_group';
    default: return 'card.click_turn.rejected';
  }
}

interface SubstituteToggleNoticeContext {
  appId: string;
  operatorOpenId?: string;
}

/**
 * Rejection result for the per-group substitute toggle.
 *
 * A toast only rides the synchronous callback response. The ACK wrapper passes
 * the REAL timeout state to `afterAck(timedOut)`; only when it already ACKed
 * (the handler exceeded the deadline) do we send one visible DM from the
 * receiving bot to the operator. Fast results never duplicate the toast as a DM.
 */
function substituteToggleRejection(content: string, ctx: SubstituteToggleNoticeContext): any {
  return {
    toast: { type: 'warning', content },
    afterAck: async (ackTimedOut?: boolean) => {
      if (!ackTimedOut || !ctx.operatorOpenId) return;
      try {
        await sendUserMessage(ctx.appId, ctx.operatorOpenId, content, 'text');
      } catch (err) {
        logger.warn(
          `[substitute-card] slow rejection notice failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}

/**
 * Builder argument for the shared More-Actions pin control on a card rebuilt
 * by a click handler. The pin callback only succeeds on the message that is
 * the session's current live streaming card in a stable identity state — the
 * `pin_more_actions` branch re-proves `cardMessageId === ds.streamCardId`,
 * the card nonce, `CARD_POSTING_SENTINEL` and `isStreamingCardParkedOrPending`.
 * A rebuild returned as the callback card (or written via updateMessage) for a
 * clicked historical message or a parked/pending card transition therefore
 * must pass `undefined`: `buildStreamingCard` then omits the pin button and
 * keeps the panel collapsed, so the rebuilt card never shows a pin button
 * whose clicks can only be rejected. Returns the persisted boolean for the
 * stable live card, `undefined` otherwise (fail-closed).
 */
export function clickedCardMoreActionsPinned(
  ds: DaemonSession | undefined,
  cardMessageId: string | undefined,
): boolean | undefined {
  if (!ds || !cardMessageId || cardMessageId !== ds.streamCardId) return undefined;
  if (ds.streamCardId === CARD_POSTING_SENTINEL || isStreamingCardParkedOrPending(ds)) {
    return undefined;
  }
  return ds.session.streamMoreActionsPinned === true;
}

/**
 * Pre-admission cancellation for card stop actions (`stop_turn` and `term_action`
 * `ctrlc`/`esc`). When a quota fallback chain switch already holds the bot-wide
 * mutation gate (e.g. awaiting identity preparation), `withBotTurnAdmission`
 * blocks inbound card callbacks until the switch finishes. Replicating the
 * exact `canOperate` and target/staleness checks here lets an authorized, live
 * stop button cancel the switch before its commit point without bypassing any
 * permission or stale-card guard.
 */
export function noteCardStopBeforeAdmission(
  input: unknown,
  activeSessions: Map<string, DaemonSession>,
  larkAppId?: string,
): boolean {
  const data = normalizeCardActionData(input);
  const value = data?.action?.value;
  if (!value) return false;
  const actionType = value.action;
  const isStopCard = actionType === 'stop_turn'
    || (actionType === 'term_action' && (value.key === 'ctrlc' || value.key === 'esc'));
  if (!isStopCard) return false;

  const rootId = value?.root_id;
  const ds = rootId
    ? (larkAppId
        ? getSessionByActionValue(activeSessions, rootId, larkAppId, value?.session_id, actionType)
        : activeSessions.get(rootId))
    : undefined;
  const activeSwitch = ds?.quotaFallbackChainSwitch;
  const hasActiveSwitch = !!ds && !!activeSwitch && !activeSwitch.committed && !activeSwitch.cancelled;
  const hasPendingPreStart = !!ds
    && actionType === 'stop_turn'
    && ds.pendingRepo === true
    && (ds.worktreeCreating === true || ds.pendingRepoCommitInFlight === true)
    && (!ds.worker || ds.worker.killed);
  if (!ds || (!hasActiveSwitch && !hasPendingPreStart)) return false;

  const operatorOpenId = data?.operator?.open_id;
  const cardMessageId = data?.context?.open_message_id ?? data?.open_message_id;
  const effectiveAppId = larkAppId ?? ds.larkAppId;
  const ownerDmAction = value[PERSONAL_SUBSTITUTE_OWNER_DM_ACTION_MARKER] === '1';
  const authorizedOwnerDm = ownerDmAction && authorizePersonalSubstituteOwnerDmCardAction(ds, {
    operatorOpenId, cardMessageId, sessionId: value.session_id, cardNonce: value.card_nonce,
  });
  if ((ownerDmAction && !authorizedOwnerDm)
    || (!authorizedOwnerDm && !canOperate(effectiveAppId, ds.chatId, operatorOpenId))) return false;
  if (!validateCardCliBinding(ds, value)) return false;
  if (isSessionTransferring(ds)) return false;
  const cliId = sessionCliId(ds);
  if (ds.session.pendingForkSession && cliId === 'antigravity') return false;

  if (hasPendingPreStart) {
    const replyKey = typeof value.reply_card_turn_id === 'string'
      ? replyCardKey(ds, value.reply_card_turn_id,
          typeof value.reply_card_attempt === 'number' ? value.reply_card_attempt : undefined)
      : undefined;
    if (!replyKey) return false;
    const record = new TurnReplyCardStore(config.session.dataDir).read(replyKey);
    if (!record || record.messageId !== cardMessageId || replyCardIsTerminal(record) || record.finalDelivered) {
      return false;
    }
    const isRemoteRunner = (ds.initConfig?.backendType ?? ds.session.backendType) === 'remote-runner'
      || cliId === 'remote-runner';
    return markPendingOpeningStopBeforeAdmission(ds, {
      effectiveCliId: cliId,
      isRemoteRunner,
      isRemoteCli: isRemoteCliId(cliId),
      isRemoteBackend: isRemoteBackendSession(ds),
      isSessionTransferring: false,
      turnId: replyKey.turnId,
      requireExactTurnId: true,
      cancelledByCardInput: input && typeof input === 'object' ? input : undefined,
    });
  }

  if (!ds.worker || ds.worker.killed) return false;

  if (actionType === 'stop_turn') {
    if (cliId !== 'codex-app' && ds.initConfig?.codexRpcInput === true) return false;
    const replyKey = typeof value.reply_card_turn_id === 'string'
      ? replyCardKey(ds, value.reply_card_turn_id,
          typeof value.reply_card_attempt === 'number' ? value.reply_card_attempt : undefined)
      : undefined;
    if (replyKey) {
      const record = new TurnReplyCardStore(config.session.dataDir).read(replyKey);
      if (!record || record.messageId !== cardMessageId || replyCardIsTerminal(record) || record.finalDelivered) {
        return false;
      }
      if (cliId !== 'codex-app' && ds.replyCardRunningTurnId !== replyKey.turnId) return false;
      if (cliId === 'remote-runner' && !remoteReplyCardCanStop(ds)) return false;
    }
    if (cliId === 'codex-app') {
      const target = ds.codexAppInterruptTarget;
      const streamTarget = codexAppStopCardTarget(ds);
      if (!target || (replyKey
        ? target.replyTurnId !== replyKey.turnId || target.dispatchAttempt !== replyKey.dispatchAttempt
        : !cardMessageId || cardMessageId !== ds.streamCardId || value.card_nonce !== ds.streamCardNonce
          || !streamTarget || value.codex_app_stop_target !== streamTarget)) {
        return false;
      }
      return cancelQuotaFallbackChainSwitch(ds, {
        worker: ds.worker,
        ...(target.replyTurnId ? { turnId: target.replyTurnId } : {}),
      });
    }
    return cancelQuotaFallbackChainSwitch(ds, {
      worker: ds.worker,
      ...(replyKey ? { turnId: replyKey.turnId } : {}),
    });
  }

  return cancelQuotaFallbackChainSwitch(ds, { worker: ds.worker });
}

export function parseOncallImprovementDecision(value: any): {
  proposalId: string;
  version: string;
  decision: 'approve' | 'reject';
  includeWikiNotes?: boolean;
} | undefined {
  if (typeof value?.proposalId !== 'string' || typeof value.version !== 'string'
    || (value.decision !== 'approve' && value.decision !== 'reject')) return undefined;
  if (value.includeWikiNotes !== undefined && typeof value.includeWikiNotes !== 'boolean') return undefined;
  return {
    proposalId: value.proposalId,
    version: value.version,
    decision: value.decision,
    ...(typeof value.includeWikiNotes === 'boolean' ? { includeWikiNotes: value.includeWikiNotes } : {}),
  };
}

export async function handleCardAction(input: unknown, deps: CardHandlerDeps, larkAppId?: string): Promise<any> {
  const data = normalizeCardActionData(input);
  logCardActionDiagnostics('handler', input, data);
  const { activeSessions, lastRepoScan } = deps;
  // turnId is forwarded only when the caller actually has a turn anchor
  // (e.g. the pendingRepo confirmation) — most card actions have none.
  let sessionReply = (
    rid: string,
    content: string,
    msgType?: string,
    turnId?: string,
    opts?: WorkerSessionReplyOptions,
  ) =>
    opts !== undefined
      ? deps.sessionReply(rid, content, msgType, larkAppId, turnId, opts)
      : turnId !== undefined
        ? deps.sessionReply(rid, content, msgType, larkAppId, turnId)
        : deps.sessionReply(rid, content, msgType, larkAppId);
  const action = data?.action;
  const value = action?.value;
  const cardMessageId = data?.context?.open_message_id ?? data?.open_message_id;

  if (logger.isDebug()) {
    logger.debug(
      `[card] app=${larkAppId ?? '?'} op=${data?.operator?.open_id ?? '?'} ` +
      `action=${value?.action ?? action?.option ?? '?'} root=${value?.root_id ?? '?'}`,
    );
  }

  if (value?.action === 'secretary_review' && deps.secretaryReviewAction && larkAppId) {
    return deps.secretaryReviewAction(data, larkAppId);
  }
  if (value?.action === GUEST_APPROVAL_ACTION && deps.guestApprovalAction && larkAppId) {
    return deps.guestApprovalAction(data, larkAppId);
  }
  if (value?.action?.startsWith('external_actor_authorization_') && deps.externalAuthorizationCardAction && larkAppId) {
    return deps.externalAuthorizationCardAction(data, larkAppId);
  }
  if (value?.action?.startsWith('bytedcli_daily_')) {
    return handleBytedcliDailyCardAction(data);
  }

  // Check ALLOWED_USERS for sensitive actions.
  // Use the receiving bot's allowedUsers — the operator open_id in card actions
  // is scoped to the app that received the callback.
  const operatorOpenId = data?.operator?.open_id;
  const revalidateOwnerActionWrite = async (opts?: WorkerSessionReplyOptions) => {
    await opts?.beforeWrite?.();
    const currentDs = getSessionByActionValue(activeSessions, value!.root_id, larkAppId, value!.session_id, value!.action);
    if (!authorizePersonalSubstituteOwnerDmCardAction(currentDs, {
      operatorOpenId, cardMessageId, sessionId: value!.session_id, cardNonce: value!.card_nonce,
    })) throw new Error('personal substitute owner action authorization changed');
  };
  let authorizedPersonalOwnerDmAction = false;
  if (value?.[PERSONAL_SUBSTITUTE_OWNER_DM_ACTION_MARKER] === '1') {
    const rootId = value.root_id;
    const ds = rootId && larkAppId
      ? getSessionByActionValue(activeSessions, rootId, larkAppId, value.session_id, value.action)
      : undefined;
    authorizedPersonalOwnerDmAction = authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId,
      cardMessageId,
      sessionId: value.session_id,
      cardNonce: value.card_nonce,
    });
    if (!authorizedPersonalOwnerDmAction) {
      return { toast: { type: 'warning', content: t('card.substitute_owner.denied', undefined, localeForBot(larkAppId)) } };
    }
    // Any auxiliary reply produced by this action (restart status, archive
    // errors, command receipts, exported text) stays in the verified owner DM.
    // The default sessionReply would instead return it to the source chat.
    sessionReply = (_rid, content, msgType, _turnId, opts) => sendUserMessage(
      larkAppId!, operatorOpenId!, content, msgType, opts?.uuid, undefined,
      { beforeWrite: () => revalidateOwnerActionWrite(opts) },
    );
  }
  /**
   * Sub-handlers receive the full dependency signature
   * (rid, content, msgType, appId, turnId, opts); a few local call sites use the
   * legacy shorthand (rid, content, msgType, turnId, opts). Normalize both and
   * forward with the exact trailing arity of `deps.sessionReply`, so existing
   * call-contract mocks keep observing the same arguments. An owner-DM card
   * action is rerouted to the verified owner DM with a write-time re-check.
   */
  const routeSessionReply = (
    rid: string,
    content: string,
    msgType?: string,
    appIdOrTurnId?: string,
    turnIdOrOpts?: string | WorkerSessionReplyOptions,
    opts?: WorkerSessionReplyOptions,
  ): Promise<string> => {
    let appId: string | undefined = larkAppId;
    let turnId: string | undefined;
    let options: WorkerSessionReplyOptions | undefined;
    if (opts !== undefined) {
      // Full dependency form with options in the sixth position.
      appId = appIdOrTurnId;
      turnId = typeof turnIdOrOpts === 'string' ? turnIdOrOpts : undefined;
      options = opts;
    } else if (turnIdOrOpts && typeof turnIdOrOpts === 'object') {
      // Legacy local shorthand: fourth arg is the turnId, fifth is options.
      turnId = appIdOrTurnId;
      options = turnIdOrOpts;
    } else if (turnIdOrOpts !== undefined) {
      // Full five-arg form: appId then turnId.
      appId = appIdOrTurnId;
      turnId = turnIdOrOpts;
    } else if (appIdOrTurnId !== undefined) {
      if (appIdOrTurnId.startsWith('cli_') || appIdOrTurnId.startsWith('app_')) {
        appId = appIdOrTurnId;
      } else {
        turnId = appIdOrTurnId;
      }
    }
    if (authorizedPersonalOwnerDmAction) {
      return sendUserMessage(
        larkAppId!, operatorOpenId!, content, msgType, options?.uuid, undefined,
        { beforeWrite: () => revalidateOwnerActionWrite(options) },
      );
    }
    if (options !== undefined) return deps.sessionReply(rid, content, msgType, appId!, turnId, options);
    if (turnId !== undefined) return deps.sessionReply(rid, content, msgType, appId!, turnId);
    return deps.sessionReply(rid, content, msgType, appId!);
  };
  const privateNotice = (
    currentDs: DaemonSession,
    root: string,
    operator: string | undefined,
    content: string,
    msgType: 'text' | 'interactive',
  ): Promise<void> => authorizedPersonalOwnerDmAction
    ? sessionReply(root, content, msgType).then(() => undefined)
    : deliverEphemeralOrReply(currentDs, operator, content, msgType, () => sessionReply(root, content, msgType));
  if (value?.action === ONCALL_IMPROVEMENT_ACTION || value?.action === ONCALL_IMPROVEMENT_PAIR_ACTION) {
    const runtime = larkAppId ? getOncallImprovementRuntime(larkAppId) : undefined;
    const english = larkAppId && localeForBot(larkAppId) === 'en';
    const refused = { toast: { type: 'warning', content: english ? 'Owner required or card expired' : '仅主人可操作，或卡片已失效' } };
    if (!runtime || !operatorOpenId || !cardMessageId || typeof value.nonce !== 'string') return refused;
    if (value.action === ONCALL_IMPROVEMENT_PAIR_ACTION) {
      if (!runtime.confirmDashboardPair(operatorOpenId, cardMessageId, value.nonce)) return refused;
      return { toast: { type: 'success', content: english ? 'Dashboard verified' : 'Dashboard 已验证' } };
    }
    const parsed = parseOncallImprovementDecision(value);
    if (!parsed) return refused;
    const result = runtime.decide({ id: parsed.proposalId, version: parsed.version, owner: operatorOpenId,
      decision: parsed.decision,
      ...(parsed.includeWikiNotes !== undefined ? { includeWikiNotes: parsed.includeWikiNotes } : {}),
      card: { nonce: value.nonce, messageId: cardMessageId } });
    if (result === 'invalid_proposal' || result === 'superseded') return refused;
    if (result === 'wiki_notes_confirmation_required') {
      return {
        toast: {
          type: 'warning',
          content: english
            ? 'Review the full Wiki Markdown and approve in Dashboard'
            : '请在 Dashboard 查看完整 Wiki 笔记 Markdown 后再批准',
        },
      };
    }
    return {
      toast: { type: 'info', content: english ? 'Decision recorded' : '已记录操作' },
      afterAck: async () => {
        if (result === 'approved') runtime.processApplies();
        await runtime.refreshCard(value.proposalId);
      },
    };
  }
  if (value?.action === BOT_MEMORY_PROPOSAL_ACTION) {
    const english = !!(larkAppId && localeForBot(larkAppId) === 'en');
    const refused = { toast: { type: 'warning', content: english ? 'Owner required or card expired' : '仅主人可操作，或卡片已失效' } };
    if (
      !larkAppId
      || !operatorOpenId
      || !cardMessageId
      || typeof value.proposalId !== 'string'
      || typeof value.nonce !== 'string'
      || (value.decision !== 'approve' && value.decision !== 'reject' && value.decision !== 'submit' && value.decision !== 'never_all')
    ) return refused;
    const owner = getStrictOwnerOpenId(larkAppId);
    if (!owner || operatorOpenId !== owner) return refused;
    const memoryOpts = {
      dataDir: config.session.dataDir,
      listSessions: () => sessionStore.listSessionsStrict(),
    };
    const proposalId = value.proposalId;
    const nonce = value.nonce;
    const decision = value.decision;
    const proposal = getBotMemoryProposal(larkAppId, proposalId, memoryOpts);
    if (
      !proposal
      || proposal.status !== 'pending'
      || !proposal.cardMessageId
      || cardMessageId !== proposal.cardMessageId
      || nonce !== proposal.nonce
    ) return refused;
    let choices: Array<'write' | 'skip' | 'never'> | undefined;
    if (decision === 'never_all') {
      if (proposal.changes.length === 0) return refused;
      choices = proposal.changes.map(() => 'never');
    } else if (decision === 'submit') {
      const form = action?.form_value;
      if (!form || typeof form !== 'object' || Array.isArray(form)) return refused;
      choices = [];
      for (let index = 0; index < proposal.changes.length; index += 1) {
        const choice = form[`memory_choice_${index}`];
        // `skip` remains valid for old cards and decisions saved before the two-choice UI.
        if (choice !== 'write' && choice !== 'skip' && choice !== 'never') return refused;
        choices.push(choice);
      }
    }
    const requestedChoices = choices ?? proposal.changes.map(() => 'write');
    if (proposal.submittedChoices && (decision === 'reject'
      || JSON.stringify(proposal.submittedChoices) !== JSON.stringify(requestedChoices))) {
      return { toast: { type: 'warning', content: english
        ? 'A different selection was already submitted and is being resumed.'
        : '之前提交的选择不同，正在恢复处理。' } };
    }
    const resolveOpts = {
      ...memoryOpts,
      resolvedBy: `lark:${operatorOpenId}`,
      current: () => getStrictOwnerOpenId(larkAppId) === operatorOpenId,
      cardNonce: nonce,
      cardMessageId,
      choices,
    };
    const refreshFallbackCard = async () => {
      try {
        const latest = getBotMemoryProposal(larkAppId, proposalId, memoryOpts);
        if (!latest?.cardMessageId) return;
        let botName = larkAppId;
        try { botName = effectiveBotDisplayName(getBot(larkAppId), larkAppId); } catch { /* fallback to appId */ }
        const path = `/#/bot-defaults?bot=${encodeURIComponent(larkAppId)}&tab=memory`;
        const login = buildPlatformDashboardLoginUrl(path);
        const origin = resolveDashboardOrigin();
        const dashboardUrl = login?.startsWith('https://')
          ? login
          : (origin && /^https?:\/\//.test(origin) ? origin + path : undefined);
        const cardJson = buildBotMemoryProposalCard(latest, { botName, english, dashboardUrl });
        await updateMessage(larkAppId, latest.cardMessageId, cardJson);
      } catch (refreshErr) {
        logger.warn(`[bot-memory] fallback card refresh failed (${larkAppId}/${proposalId}): ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`);
      }
    };
    return {
      toast: {
        type: 'info',
        content: decision !== 'reject'
          ? (english ? 'Applying memory changes…' : '正在应用记忆变更…')
          : (english ? 'Proposal rejected' : '已忽略本次记忆提案'),
      },
      afterAck: async () => {
        try {
          if (decision !== 'reject') {
            await approveBotMemoryProposal(larkAppId, proposalId, resolveOpts);
          } else {
            await rejectBotMemoryProposal(larkAppId, proposalId, resolveOpts);
          }
        } catch (err) {
          const code = err instanceof BotMemoryError ? err.code : 'unknown';
          logger.warn(`[bot-memory] card decision failed (${larkAppId}/${proposalId}, ${decision}, ${code}): ${err instanceof Error ? err.message : String(err)}`);
          // approveBotMemoryProposal already fires onResolved when marking conflict;
          // only fall back here for non-conflict errors to avoid duplicate updateMessage calls.
          if (code !== 'proposal_conflict') {
            await refreshFallbackCard();
          }
        }
      },
    };
  }
  if (value?.action === 'preview_card_action') {
    const ds = getSessionByActionValue(activeSessions, undefined, larkAppId, value.session_id, value.action);
    if (!ds || !larkAppId || !operatorOpenId || !cardMessageId || typeof value.card_key !== 'string'
      || !canOperate(larkAppId, ds.chatId, operatorOpenId, data.operator?.union_id)
      || !validatePrincipalLaneCardActionAuthority(ds, cardMessageId, activeSessions)) {
      return { toast: { type: 'warning', content: '预览操作不可用' } };
    }
    const path = previewCardPath(config.session.dataDir, larkAppId, ds.session.sessionId, value.card_key);
    const action = resolvePreviewAction(path, cardMessageId, value);
    if (!action) return { toast: { type: 'warning', content: '预览按钮已失效' } };
    const hook = process.env.BOTMUX_PREVIEW_ACTION_HOOK;
    if (!hook) return { toast: { type: 'warning', content: '尚未配置预览动作处理器' } };
    try {
      await runPreviewHook(hook, [ds.session.sessionId, action.action, action.id, ...(action.target ? [action.target] : [])]);
      return { toast: { type: 'success', content: '预览操作已完成' } };
    } catch {
      return { toast: { type: 'error', content: '预览动作处理失败' } };
    }
  }
  // ─── 机器过载告警卡动作（overload_clean_stopped / overload_suspend_idle / noop）──
  // 不绑 session。owner 强闸门 + nonce 一次性核销（每按钮各一次，防重复点/超时重投/旧卡）。
  // 点完不替换成死卡：重建同一张卡，把点过的按钮标 done+数量并 disabled，另一个仍可点。
  if (value?.action === OVERLOAD_ACTION_NOOP) {
    // 已完成的按钮（disabled 兜底）——个别客户端仍会回调，给个 toast 不做任何事。
    return { toast: { type: 'info', content: '该操作已执行过' } };
  }
  if (value?.action && (value.action === OVERLOAD_ACTION_CLEAN_STOPPED || value.action === OVERLOAD_ACTION_SUSPEND_IDLE) && larkAppId) {
    const owner = getOwnerOpenId(larkAppId);
    if (!operatorOpenId || operatorOpenId !== owner) {
      logger.info(`Overload action "${value.action}" blocked for non-owner: ${operatorOpenId}`);
      return { toast: { type: 'error', content: '仅 owner 可操作' } };
    }
    // Parse the card state carried on the button. Missing/corrupt → treat as a
    // stale card (daemon restart drops the nonce too).
    let st: OverloadCardState;
    try { st = JSON.parse(value.st ?? ''); } catch { return JSON.parse(buildOverloadExpiredCard()); }
    if (!st?.nonce) return JSON.parse(buildOverloadExpiredCard());
    // One-shot per (nonce, action): the OTHER button on the same card stays
    // clickable (different action), but this button can't re-fire.
    if (!claimOverloadNonce(st.nonce, value.action)) {
      return JSON.parse(buildOverloadExpiredCard('这个按钮已点过，或该告警卡已过期。'));
    }
    const mode = value.action === OVERLOAD_ACTION_CLEAN_STOPPED ? 'clean_stopped' : 'suspend_idle';
    let affected: number;
    try {
      affected = await sweepHostOverload(mode);
    } catch (err) {
      logger.warn(`[overload] ${value.action} failed: ${err instanceof Error ? err.message : String(err)}`);
      // Only the destructive sweep is guarded here: roll back the claim so a
      // transient sweep failure doesn't permanently burn the button — the owner
      // can click it again to retry. (The post-sweep count refresh below is
      // deliberately outside this try: once the sweep has run, its failure must
      // not re-open the button for a second destructive run.)
      releaseOverloadNonce(st.nonce, value.action);
      return { toast: { type: 'error', content: '执行失败，请稍后重试或用 CLI 手动处理' } };
    }
    if (mode === 'clean_stopped') st.cleanedN = affected; else st.suspendedN = affected;
    // Refresh the machine-wide candidate counts so the still-live button and
    // the header reflect what's left after this sweep. Best-effort: the sweep
    // already succeeded, so a count failure must not roll back the nonce.
    try {
      const counts = await countHostOverload();
      st.stopped = counts.stopped;
      st.idle = counts.idle;
    } catch (err) {
      logger.warn(`[overload] post-sweep count refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    logger.info(`[overload] ${value.action} by owner ${operatorOpenId}: affected=${affected}, remaining stopped=${st.stopped} idle=${st.idle}`);
    // Rebuild the SAME card: clicked button → ✓done+disabled, other → still live.
    return JSON.parse(buildOverloadAlertCard(st));
  }
  // ─── 过载告警卡：重启浏览器（overload_restart_browser）────────────────────
  // owner 强闸门 + 按 bundleId 分开的一次性 nonce 核销（可分别重启 Arc/Chrome/Edge，
  // 各一次）。重启在本机 daemon 直接执行（浏览器就跑在本机），不跨 daemon 扇出。
  if (value?.action === OVERLOAD_ACTION_RESTART_BROWSER && larkAppId) {
    const owner = getOwnerOpenId(larkAppId);
    if (!operatorOpenId || operatorOpenId !== owner) {
      logger.info(`Overload browser-restart blocked for non-owner: ${operatorOpenId}`);
      return { toast: { type: 'error', content: '仅 owner 可操作' } };
    }
    const bundleId = typeof value.bundleId === 'string' ? value.bundleId : '';
    if (!bundleId) return { toast: { type: 'error', content: '按钮缺少 bundleId' } };
    let st: OverloadCardState;
    try { st = JSON.parse(value.st ?? ''); } catch { return JSON.parse(buildOverloadExpiredCard()); }
    if (!st?.nonce) return JSON.parse(buildOverloadExpiredCard());
    // Fail-closed against config drift: the button lives
    // on a card that stays clickable for the nonce's 1h TTL, but the config's
    // enabled targets can change underneath it (a target disabled via
    // `enabled:false` or removed entirely). Before we quit a real host browser,
    // require the bundleId to be present BOTH on this card's `st.browsers` (it
    // was a rendered button, not a forged value) AND in the live resolved
    // enabled targets (it's still an allowed target right now). Either miss →
    // refuse without touching the browser, so a stale card can't kill a browser
    // the operator has since taken off the allow-list.
    const target = (st.browsers ?? []).find(b => b.bundleId === bundleId);
    let liveTargets: ReturnType<typeof resolveBrowserTargets> = [];
    try {
      const alertCfg = (readGlobalConfig().hostOverloadAlert ?? {}) as { browserRestartTargets?: unknown };
      liveTargets = resolveBrowserTargets(alertCfg.browserRestartTargets);
    } catch { /* resolver is pure over config; treat a throw as "no live targets" → fail-closed below */ }
    const liveTarget = liveTargets.find(t => t.bundleId === bundleId);
    if (!target || !liveTarget) {
      logger.info(`[overload] restart browser refused (config drift): bundleId=${bundleId} onCard=${!!target} liveEnabled=${!!liveTarget}`);
      return JSON.parse(buildOverloadExpiredCard('该浏览器的重启配置已变更或卡片已过期，未执行。'));
    }
    const label = target.label ?? liveTarget.label ?? bundleId;
    // One-shot per (nonce, bundleId): each browser button burns its own claim so
    // the owner can bounce several browsers on one card, but none twice.
    const claimKey = `${OVERLOAD_ACTION_RESTART_BROWSER}:${bundleId}`;
    if (!claimOverloadNonce(st.nonce, claimKey)) {
      return JSON.parse(buildOverloadExpiredCard('这个按钮已点过，或该告警卡已过期。'));
    }
    const openArgs = liveTarget.openArgs;
    let result;
    try {
      result = await restartBrowser({ bundleId, ...(openArgs ? { openArgs } : {}) });
    } catch (err) {
      logger.warn(`[overload] restart browser ${label} threw: ${err instanceof Error ? err.message : String(err)}`);
      releaseOverloadNonce(st.nonce, claimKey);
      // Return a VISIBLE card, not a toast: the handler can
      // run up to ~12s (quit-wait), which exceeds the 2.5s card-ACK window — a
      // toast-only result after that ACK is silently dropped by the dispatcher.
      // buildOverloadBrowserFailureCard renders a patchable card carrying the
      // rebuilt alert `st`, so the owner actually sees the failure + can retry.
      return JSON.parse(buildOverloadBrowserFailureCard(st, label, '重启失败，请稍后重试'));
    }
    if (!result.ok) {
      // Quit never happened (e.g. unsaved-changes dialog) — nothing was killed;
      // release the claim so the owner can retry after handling the dialog. Same
      // reasoning as above: deliver via a patchable card, never a toast.
      logger.warn(`[overload] restart browser ${label} not ok: ${result.error ?? 'unknown'}`);
      releaseOverloadNonce(st.nonce, claimKey);
      return JSON.parse(buildOverloadBrowserFailureCard(st, label, result.error ?? '重启失败'));
    }
    if (!result.relaunched) {
      // Quit succeeded but relaunch failed: the browser is
      // now DOWN, not restarted. Do NOT mark it「✓已重启」and do NOT burn the
      // claim — release it so the owner can retry the reopen. Report the true
      // state (已退出未重开) on a patchable card.
      logger.warn(`[overload] browser ${label} quit but relaunch failed: ${result.error ?? 'unknown'}`);
      releaseOverloadNonce(st.nonce, claimKey);
      return JSON.parse(buildOverloadBrowserFailureCard(st, label, `已退出但重开失败：${result.error ?? '未知错误'}。可再点一次重试重开`));
    }
    // Mark this browser done on the card (button → ✓已重启, disabled).
    st.restartedBrowsers = [...new Set([...(st.restartedBrowsers ?? []), bundleId])];
    logger.info(`[overload] browser ${label} restarted by owner ${operatorOpenId} (relaunched=${result.relaunched})`);
    return JSON.parse(buildOverloadAlertCard(st));
  }
  if (value?.action === CLI_RUNTIME_UPGRADE_ACTION && larkAppId) {
    return handleCliRuntimeUpgradeClick({
      larkAppId, operatorOpenId, messageId: cardMessageId, nonce: value.nonce,
    }, localeForBot(larkAppId));
  }
  // ─── tmux 升级提醒卡（tmux_upgrade_*）────────────────────────────────────
  // 不绑 session。管理员闸门 + 卡片 nonce + 同时只跑一个任务都在 advisor 里；
  // 只有主 daemon 注册了 advisor，别的进程收到点击只回「稍后再试」。
  if (isTmuxUpgradeAction(value?.action) && larkAppId) {
    return handleTmuxUpgradeCardAction({
      action: value.action,
      nonce: value.nonce,
      messageId: cardMessageId,
      operatorOpenId,
      larkAppId,
    }, localeForBot(larkAppId));
  }
  // The person answers whether this bot may use the login they share across
  // bots. Only the person the card was sent to may answer it.
  if (value?.action === SHARED_LOGIN_CONSENT_ACTION && larkAppId) {
    const loc = localeForBot(larkAppId);
    if (!operatorOpenId || operatorOpenId !== value.target_open_id) {
      return { toast: { type: 'error', content: t('card.shared_login_consent.not_you', undefined, loc) } };
    }
    if (typeof value.issued_at !== 'number' || Date.now() - value.issued_at > SHARED_LOGIN_CONSENT_CARD_TTL_MS) {
      return { toast: { type: 'error', content: t('card.shared_login_consent.expired', undefined, loc) } };
    }
    const allowed = value.decision === 'allow';
    const { unionId } = await resolveCardOperatorUnionId(data, larkAppId);
    noteSenderUnionId(larkAppId, operatorOpenId, unionId);
    if (allowed) grantSharedLoginConsent(larkAppId, operatorOpenId);
    else declineSharedLoginConsent(larkAppId, operatorOpenId);
    if (allowed && !sharedLoginConsented(larkAppId, operatorOpenId)) {
      return { toast: { type: 'error', content: t('card.shared_login_consent.unsaved', undefined, loc) } };
    }
    if (!allowed) {
      if (sharedLoginConsented(larkAppId, operatorOpenId) || !sharedLoginDeclined(larkAppId, operatorOpenId)) {
        return { toast: { type: 'error', content: t('card.shared_login_consent.unsaved', undefined, loc) } };
      }
      requireMeegoConsentForPublishedIdentities(config.session.dataDir, operatorOpenId);
      return JSON.parse(sharedLoginConsentResultCard('denied', 'Meego', loc));
    }
    const continuing = meegoAuthorizationContinuation.consentGranted(larkAppId, operatorOpenId) > 0;
    return JSON.parse(sharedLoginConsentResultCard(continuing ? 'continuing' : 'allowed', 'Meego', loc));
  }
  // ─── 群内智能体无人自动往返确认卡动作（bot_round_continue/exempt/stop）──────
  // 不绑定 session，必须在 session 解析之前处理。仅获准真人可操作，严守 nonce +
  // card_message_id + chat_id + app_id + 24h TTL + 实时策略模式校验，绝不撤销对话授权或关闭硬熔断。
  if (isBotRoundConfirmAction(value?.action) && larkAppId) {
    const resolvedOperator = await resolveCardOperatorUnionId(data, larkAppId);
    const resolvedUnionId = resolvedOperator.unionId ?? data.operator?.union_id;
    const enrichedData = resolvedUnionId && data.operator && !data.operator.union_id
      ? { ...data, operator: { ...data.operator, union_id: resolvedUnionId } }
      : data;
    return await handleBotRoundConfirmCardActionAsync(enrichedData, larkAppId, {
      dataDir: config.session.dataDir,
      isAuthorizedHuman: ({ larkAppId: appId, chatId, operatorOpenId: opOpenId, operatorUnionId }) => {
        if (isKnownPeerBot(config.session.dataDir, appId, opOpenId)) return false;
        // Mirror evaluateTalk / canOperateInternal: bot admins always take
        // precedence over blockedUsers; non-admins fall through to canTalk
        // which enforces resolvedBlockedUsers.
        if (isBotAdmin(appId, opOpenId)) return true;
        return canTalk(appId, chatId, opOpenId, undefined, operatorUnionId, 'group');
      },
      getCurrentPolicyMode: (appId, chatId) => {
        try {
          return resolveGroupChatPolicy(getBot(appId).config, chatId).botRounds.effective.mode;
        } catch {
          return undefined;
        }
      },
      getCurrentPolicyMaxRounds: (appId, chatId) => {
        try {
          return resolveGroupChatPolicy(getBot(appId).config, chatId).botRounds.effective.maxRounds;
        } catch {
          return undefined;
        }
      },
      listAuthorizedCoHostedPeers: ({ excludeAppId, chatId, operatorUnionId }) => {
        // Production runs one daemon process per bot, so getAllBots() only holds
        // this process's own bot. Merge loadBotConfigsCached() from disk with
        // getAllBots() so both multi-process daemons and in-memory tests discover
        // all co-hosted bots cleanly.
        const peerConfigs = new Map<string, BotConfig>();
        try {
          for (const cfg of loadBotConfigsCached()) {
            if (cfg.larkAppId && cfg.larkAppId !== excludeAppId && cfg.apiOnly !== true && !isBotEntryDisabled(cfg)) {
              peerConfigs.set(cfg.larkAppId, cfg);
            }
          }
        } catch { /* config file optional in isolated unit tests */ }
        const localBotsByAppId = new Map<string, ReturnType<typeof getAllBots>[number]>();
        for (const candidate of getAllBots()) {
          const peerAppId = candidate.config.larkAppId;
          if (peerAppId && peerAppId !== excludeAppId && candidate.config.apiOnly !== true && !isBotEntryDisabled(candidate.config)) {
            peerConfigs.set(peerAppId, candidate.config);
            localBotsByAppId.set(peerAppId, candidate);
          }
        }
        const peers: CoHostedPeerPolicy[] = [];
        for (const [peerAppId, peerCfg] of peerConfigs) {
          const peerPolicy = resolveGroupChatPolicy(peerCfg, chatId);
          // Cross-app authorization NEVER reuses app-scoped `ou_` from `excludeAppId`.
          // Require either tenant-scoped `union_id` match against the peer bot's
          // published admin unions, OR open human talk in this chat with no
          // blockedUsers configured on the peer bot (fail-closed whenever the peer
          // has any blocklist, because this process cannot verify whether a non-admin
          // human clicking on `excludeAppId` is explicitly blocked on `peerAppId`).
          const peerHasBlockedUsers = Boolean(
            peerCfg.blockedUsers?.length || localBotsByAppId.get(peerAppId)?.resolvedBlockedUsers?.length,
          );
          let peerAuthorized = false;
          if (operatorUnionId) {
            const adminUnions = readBotAdminUnions(config.session.dataDir, peerAppId, peerCfg.allowedUsers);
            if (adminUnions?.admins.has(operatorUnionId)) peerAuthorized = true;
          }
          if (!peerAuthorized && peerPolicy.humans.effective === 'open' && !peerHasBlockedUsers) {
            peerAuthorized = true;
          }
          if (!peerAuthorized) continue;
          peers.push({
            appId: peerAppId,
            mode: peerPolicy.botRounds.effective.mode,
            maxRounds: peerPolicy.botRounds.effective.maxRounds,
          });
        }
        return peers;
      },
      validateLocalReplayRow: meta => evaluateApprovedBotRoundReplayRow(meta, { dataDir: config.session.dataDir }),
      isPairResetAuthorized: reset => isBotRoundHumanAuthorizedOnReceiver({
        appId: reset.targetAppId,
        chatId: reset.chatId,
        humanUnionId: reset.humanUnionId,
        dataDir: config.session.dataDir,
      }),
      onLocalOverflowNeedsCard: async ({ appId: targetAppId, chatId, topicKey, peerKey }) => {
        const localReplayFn = deps.resumeBotRoundMessage
          ? (payload: unknown, meta: { larkAppId: string; messageId: string }) => deps.resumeBotRoundMessage!(payload, meta)
          : deps.replayGrantedMessage
            ? (payload: unknown): BotRoundReplayOutcome => {
                deps.replayGrantedMessage!(payload, targetAppId);
                return { kind: 'admitted', reason: 'legacy_replay_granted' };
              }
            : undefined;
        if (!localReplayFn) return;
        await drainDeferredBotRoundInFlight({
          appId: targetAppId,
          dataDir: config.session.dataDir,
          chatId,
          topicKey,
          peerKey,
          isReady: () => true,
          replayMessageEvent: localReplayFn,
        });
      },
      onLocalReplayRetryNeeded: () => {
        const localReplayFn = deps.resumeBotRoundMessage
          ? (payload: unknown, meta: { larkAppId: string; messageId: string }) => deps.resumeBotRoundMessage!(payload, meta)
          : deps.replayGrantedMessage
            ? (payload: unknown): BotRoundReplayOutcome => {
                deps.replayGrantedMessage!(payload, larkAppId);
                return { kind: 'admitted', reason: 'legacy_replay_granted' };
              }
            : undefined;
        scheduleBotRoundOnlineRecovery({
          appId: larkAppId,
          dataDir: config.session.dataDir,
          ...(localReplayFn
            ? {
                runTick: opts => runOnlineBotRoundRecoveryPass({
                  appId: opts.appId,
                  dataDir: opts.dataDir,
                  isReady: () => true,
                  replayMessageEvent: localReplayFn,
                  reply: opts.reply,
                  now: opts.now,
                  ownerId: opts.ownerId,
                  isTurnActive: opts.isTurnActive,
                  isOwnerAlive: opts.isOwnerAlive,
                  isPairResetAuthorized: opts.isPairResetAuthorized,
                }),
              }
            : {}),
        });
      },
      notifyPeerReplay: async (peerAppId, nonce) => {
        // Same-process (tests or multi-bot process): validate, lease, durably replay, and ACK directly.
        const localReplayFn = deps.resumeBotRoundMessage
          ? (payload: unknown, meta: { larkAppId: string; messageId: string }) => deps.resumeBotRoundMessage!(payload, meta)
          : deps.replayGrantedMessage
            ? (payload: unknown): BotRoundReplayOutcome => {
                deps.replayGrantedMessage!(payload, peerAppId);
                return { kind: 'admitted', reason: 'legacy_replay_granted' };
              }
            : undefined;
        if (deps.canReplayLocally?.(peerAppId) && localReplayFn) {
          const rec = await recoverApprovedBotRoundHeldMessages({
            appId: peerAppId,
            dataDir: config.session.dataDir,
            nonce,
            isReady: () => true,
            replayMessageEvent: localReplayFn,
          });
          return rec.ready && rec.failed === 0 ? 'replayed' : 'deferred_offline';
        }
        // Separate daemon process: trigger the owning peer daemon via authenticated
        // loopback IPC (bounded 1200ms timeout to preserve Feishu's 3s card SLA).
        // If offline/unready or replay failed, approved rows remain durable in SQLite
        // for automatic re-verified recovery when the peer comes back online.
        const peerDaemon = listOnlineDaemons(config.session.dataDir).find(d => d.larkAppId === peerAppId);
        if (!peerDaemon) {
          logger.info(
            `[bot-round:${larkAppId}] co-hosted peer ${peerAppId} is offline; `
            + `approved held message(s) persisted for automatic recovery on restart`,
          );
          return 'deferred_offline';
        }
        try {
          const res = await fetchDaemonIpc(peerDaemon.ipcPort, '/api/bot-round-replay', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ nonce }),
            signal: AbortSignal.timeout(1_200),
          });
          if (res.ok) return 'replayed';
          logger.warn(`[bot-round:${larkAppId}] peer replay IPC returned HTTP ${res.status} for ${peerAppId}; deferred for automatic recovery`);
          return 'deferred_offline';
        } catch (err) {
          logger.warn(`[bot-round:${larkAppId}] peer replay IPC trigger failed for ${peerAppId}: ${err instanceof Error ? err.message : String(err)}`);
          return 'deferred_offline';
        }
      },
      replayHeldMessage: deps.resumeBotRoundMessage
        ? (payload, targetAppId, meta) => deps.resumeBotRoundMessage!(payload, {
            larkAppId: targetAppId,
            messageId: meta?.messageId ?? String((payload as any)?.message?.message_id ?? ''),
          })
        : deps.replayGrantedMessage
          ? (payload, targetAppId): BotRoundReplayOutcome => {
              deps.replayGrantedMessage!(payload, targetAppId);
              return { kind: 'admitted', reason: 'legacy_replay_granted' };
            }
          : undefined,
    });
  }
  // ─── 群内授权卡片动作（限制提交 + grant/revoke，talk-only）──────────────────
  // 不绑定 session，必须在 session 解析之前处理。owner 强闸门 + nonce 校验。
  if (value?.action && (
    value.action === 'grant_chat'
    || value.action === 'grant_global'
    || value.action === 'grant_deny'
    || value.action === 'grant_set_duration'
    || value.action === 'grant_set_quota'
  ) && larkAppId) {
    const loc = localeForBot(larkAppId);
    // 管理员强闸门：必须是当前 app 的管理员（owner 或 co-owner / allowedUsers）
    if (!operatorOpenId || !isBotAdmin(larkAppId, operatorOpenId)) {
      logger.info(`Grant action "${value.action}" blocked for non-owner: ${operatorOpenId}`);
      return { toast: { type: 'error', content: t('card.grant.toast_owner_only', undefined, loc) } };
    }
    // 一次 /grant 可带多个目标（多人/多 bot），共用一张卡 + 同一 nonce。
    // 兼容旧卡（重启前发出的单目标卡只带 target_open_id）：归一成数组。
    const targets: string[] = Array.isArray(value.target_open_ids)
      ? value.target_open_ids
      : (value.target_open_id ? [value.target_open_id] : []);
    const grantChatId = value.chat_id;
    const nonce = value.nonce;
    // 转投管理员私聊的申请卡：申请人看不到这张卡，处置结果要另发回原会话。
    const delivery: GrantCardDelivery | undefined = value.delivery === 'dm_p2p' || value.delivery === 'dm_group'
      ? value.delivery
      : undefined;
    const originChatName = typeof value.chat_name === 'string' ? value.chat_name : undefined;
    const names: string[] = Array.isArray(value.target_names)
      ? value.target_names.map((name: unknown) => typeof name === 'string' ? name : '')
      : [];
    // 新版申请卡透传的已确认身份；旧卡无此字段，逐项进入三态补全而不是默认 bot。
    const targetIdentities: unknown = value.target_identities;
    // 全部 target 都得仍 pending 且 nonce 匹配，否则视为整卡失效。
    if (!targets.length || !grantChatId || !nonce || !targets.every(tt => checkNonce(larkAppId, grantChatId, tt, nonce))) {
      return { toast: { type: 'error', content: t('card.grant.toast_expired', undefined, loc) } };
    }
    // 兼容已发出的旧卡：旧卡用下拉 callback 暂存限制，新卡在授权按钮的 form_submit
    // 中一次提交有效期和额度。两条路径都必须走服务端校验，不能信任卡片输入。
    if (value.action === 'grant_set_duration' || value.action === 'grant_set_quota') {
      const selected = action?.option;
      const parsed = value.action === 'grant_set_duration'
        ? normalizeGrantDurationOption(selected)
        : normalizeGrantQuotaOption(selected);
      if (parsed === null) {
        return { toast: { type: 'error', content: t('card.grant.toast_bad_limit', undefined, loc) } };
      }
      const updated = updatePendingGrantLimits(
        larkAppId,
        grantChatId,
        targets,
        nonce,
        value.action === 'grant_set_duration'
          ? { durationMs: parsed ?? null }
          : { quota: parsed ?? null },
      );
      if (updated === 'ok') return { toast: { type: 'success', content: t('card.grant.toast_limit_staged', undefined, loc) } };
      return { toast: { type: 'error', content: t(updated === 'unsaved' ? 'card.grant.toast_unsaved' : 'card.grant.toast_expired', undefined, loc) } };
    }
    // 拒绝：只把卡更新成「已拒绝」+ 全部目标进 deny 冷却，绝不触碰 grant-store。
    // 返回原始卡 body，由 dispatcher 包成 in-place patch（不再走 updateMessage 双写）。
    if (value.action === 'grant_deny') {
      // 拒绝落不了盘就不显示「已拒绝」：否则重启后旧卡复活，授权按钮能推翻这次拒绝。
      if (!denyPending(larkAppId, grantChatId, targets)) {
        return { toast: { type: 'error', content: t('card.grant.toast_unsaved', undefined, loc) } };
      }
      if (delivery) {
        notifyGrantRequesterInOrigin(larkAppId, grantChatId, 'deny', delivery, targets, names, targetIdentities, loc);
      }
      return JSON.parse(buildGrantResultCard('deny', loc));
    }
    // 新卡在授权按钮的 form_submit 里一次提交有效期和额度（undefined = 永久 / 不限），
    // 优先于 pending 上暂存的限制（那是旧卡下拉 callback 的暂存）。
    const formValue = action?.form_value;
    let formLimits: { quota: number | undefined; durationMs: number | undefined } | undefined;
    if (formValue) {
      const duration = normalizeGrantDurationOption(formValue.grant_duration);
      const quota = normalizeGrantQuotaOption(
        typeof formValue.grant_quota === 'string' ? formValue.grant_quota.trim() : formValue.grant_quota,
      );
      if (quota === null) {
        return { toast: { type: 'error', content: t('card.grant.toast_bad_quota', undefined, loc) } };
      }
      if (duration === null) {
        return { toast: { type: 'error', content: t('card.grant.toast_bad_limit', undefined, loc) } };
      }
      formLimits = { quota, durationMs: duration };
    }
    // 授权（talk-only）：grant_chat 写本群 chatGrants，grant_global 写全局 globalGrants，
    // 两者都绝不碰 allowedUsers（operate 只由 bots.json 配）。逐个落库，统计成功/失败。
    const kind = value.action === 'grant_global' ? 'global' as const : 'chat' as const;
    const idToName = new Map<string, string>();
    const idToIdentity = new Map<string, unknown>();
    targets.forEach((tt, i) => {
      idToName.set(tt, names[i] ?? '');
      idToIdentity.set(tt, Array.isArray(targetIdentities) ? targetIdentities[i] : undefined);
    });
    // 先核销整张卡的 nonce（内存 + 磁盘）再落授权：核销落不了盘就不授权，否则旧 nonce 会在
    // daemon 重启后复活，迟到的回调能再授权一次、把额度和有效期重置。
    const claim = claimPendingGrant(larkAppId, grantChatId, targets, nonce);
    if (!claim.ok) {
      return { toast: { type: 'error', content: t(claim.reason === 'unsaved' ? 'card.grant.toast_unsaved' : 'card.grant.toast_expired', undefined, loc) } };
    }
    // 确认时生成绝对 expiresAt，多目标共享同一组限制。
    const quota = formLimits ? formLimits.quota : claim.quota;
    const durationMs = formLimits ? formLimits.durationMs : claim.durationMs;
    const expiresAt = durationMs === undefined ? undefined : Date.now() + durationMs;
    // 触发本次授权申请的原始消息事件：授权成功后重放，用户无需再 @ 一遍。
    // 自助申请卡每次只对应一个 target，取第一个即可。待处理期间各 target 暂存的消息排在它后面。
    const replayMessages = [...(claim.messageData ? [claim.messageData] : []), ...(claim.heldMessages ?? [])];
    const granted: string[] = [];
    const failed: Array<{ openId: string; reason: string }> = [];
    for (const tt of targets) {
      // grant-store 抛异常（bots.json 读写失败、锁超时等）按落库失败处理，否则走不到下面的
      // restore，卡上的 nonce 已核销、却什么都没授权，管理员再点只会看到「已失效」。
      let res: { ok: true } | { ok: false; reason: string };
      try {
        res = kind === 'global'
          ? await addGlobalGrant(larkAppId, tt, quota, expiresAt)
          : await addChatGrant(larkAppId, grantChatId, tt, quota, expiresAt);
      } catch (err) {
        res = { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
      if (res.ok) granted.push(tt);
      else { failed.push({ openId: tt, reason: res.reason }); logger.warn(`Grant action "${value.action}" store failed for ${tt}: ${res.reason}`); }
    }
    // 全部失败：放回 pending + 不撤卡（owner 可点原卡重试），toast 报错。
    if (granted.length === 0) {
      claim.restore();
      return { toast: { type: 'error', content: t('card.grant.toast_failed', { reason: failed[0]?.reason ?? 'unknown' }, loc) } };
    }
    // 授权成功后按序重放触发本次申请的原始消息和待处理期间暂存的消息，用户无需再 @ 一遍。
    // replayGrantedMessage 内部异步执行（setImmediate）、按调用顺序串行处理，不阻塞 callback 响应。
    // 授权此刻已生效：必须在下面任何 await 之前入队，否则发送方新来的实时消息会插到暂存消息前面、先扣额度。
    if (deps.replayGrantedMessage) {
      for (const replayData of replayMessages) {
        try {
          deps.replayGrantedMessage(replayData, larkAppId);
        } catch (err) {
          logger.warn(`replay granted message failed (grant still applied): ${err}`);
        }
      }
    }
    // 部分成功：失败 target 的 pending 已随核销一起清掉——卡马上要变终态（owner 无法再点原卡重试），
    // 留着的话 isThrottled 会挡住失败 target 后续的自助申请直到 pending 过期（已落盘，重启也清不掉）。
    // 失败 target 可重新走 /grant 或自助申请；失败清单下面在原线程明确告知 owner，
    // 不做「撤卡 + 静默失败 + pending 永久卡住」。
    // 新卡直接沿用入站已确认身份；旧卡在这里补查。三态结果同时供花名册和 @ 渲染：
    // 只有 identity==='bot' 才登记/纯文本，human 必 @，unknown 永不写 observed-bots。
    const notifyTargets = await resolveGrantCardTargets(
      larkAppId,
      grantChatId,
      granted,
      granted.map(id => idToName.get(id) ?? ''),
      granted.map(id => idToIdentity.get(id)),
      delivery !== 'dm_p2p',
    );
    // /grant @bot 成功后顺带登记真实 bot 名。真人、unknown 以及 masked/空名字都不写入，
    // 避免 41050 把真人连同 ou_… 占位名污染进 <available_bots>。
    try {
      const botEntries = notifyTargets
        .filter(target => target.identity === 'bot')
        .map(target => ({ openId: target.openId, name: normalizeGrantTargetName(target.name, target.openId) ?? '' }))
        .filter(target => target.name.length > 0);
      const skipped = granted.length - botEntries.length;
      if (skipped > 0) logger.debug(`grant auto-introduce: skipped ${skipped} human/unknown/unnamed target(s)`);
      if (botEntries.length > 0) {
        recordObservedBots(config.session.dataDir, larkAppId, grantChatId, botEntries, 'introduce');
      }
    } catch (err) {
      logger.warn(`grant auto-introduce (observed) failed (grant still applied): ${err}`);
    }
    // card-builder 对确认真人始终输出原生 <at>；确认 bot 只用纯文本，不能唤醒对方拉空会话。
    // 授权成功后：**就地 patch 原卡**为终态（正文直接 @ 被授权人 + 额度/有效期），这一张卡既是
    // 「已授权」结果态、又 ping 到被授权人——无需再单独发通知卡、也无需撤回原卡（申晗 2026-07-31
    // 反馈：直接在原卡更新即可）。同步返回该 body 即完成 in-place patch，避免 deleteMessage 与
    // callback 响应竞态导致客户端 300000。仅「部分失败」仍走后台补一条文字告知。
    const resultCardBody = JSON.parse(buildGrantResultCard(
      kind, loc, quota, expiresAt, notifyTargets,
      delivery ? { delivery, chatName: originChatName } : undefined,
    ));
    if (delivery) {
      const grantedNotice = buildGrantRequesterNoticeCard(kind, delivery, notifyTargets, loc, quota, expiresAt);
      sendMessage(larkAppId, grantChatId, grantedNotice, 'interactive')
        .catch(err => logger.warn(`grant requester notice (granted) failed: ${err}`));
    }
    if (cardMessageId && failed.length > 0) {
      let replyInThread = true;
      try {
        const detail = await getMessageDetail(larkAppId, cardMessageId);
        const item = detail?.items?.[0];
        if (!item) throw new Error('no message item in getMessageDetail response');
        replyInThread = Boolean(item.thread_id);
      } catch (err) {
        logger.debug(`grant partial-failure thread-mode probe failed, defaulting to thread reply: ${err}`);
      }
      // fire-and-forget: 仅在有部分目标失败时补一条文字告知（不阻塞 callback）。
      Promise.resolve()
        .then(async () => {
          const failNames = failed.map(f => idToName.get(f.openId) || f.openId).join('、');
          try {
            await replyMessage(larkAppId, cardMessageId, t('card.grant.partial_failed', { names: failNames }, loc), 'text', replyInThread);
          } catch (err) {
            logger.warn(`grant partial-failure notice failed: ${err}`);
          }
        })
        .catch(err => logger.error(`grant post-callback background tasks failed: ${err}`));
    }
    return resultCardBody;
  }


  if (value?.action === 'close_worktree_confirm') {
    const rootId = String(value.root_id ?? '');
    const sessionId = String(value.session_id ?? '');
    if (!rootId || !sessionId || !larkAppId || !operatorOpenId) {
      return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, localeForBot(larkAppId)) } };
    }
    const target = getSessionByCardSourceIdentity(
      activeSessions, rootId, larkAppId, sessionId, 'close_worktree_confirm',
    );
    if (!target) {
      return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, localeForBot(larkAppId)) } };
    }
    const runtimeRoutingAnchor = runtimeSessionAnchorId(target);
    if (!canOperate(target.larkAppId, target.chatId, operatorOpenId)) {
      return { toast: { type: 'error', content: t('cmd.close.worktree_confirm_no_perm', undefined, localeForBot(larkAppId)) } };
    }
    const invokerOpenId = String(value.invoker_open_id ?? '');
    if (invokerOpenId && invokerOpenId !== operatorOpenId) {
      return { toast: { type: 'error', content: t('cmd.close.worktree_confirm_not_invoker', undefined, localeForBot(larkAppId)) } };
    }
    const confirmationState = String(value.confirmation_state ?? '');
    await handleCommand('/close', rootId, {
      messageId: cardMessageId ?? `close-wt-confirm-${sessionId}`,
      rootId,
      senderId: operatorOpenId,
      senderType: 'user',
      msgType: 'interactive',
      content: `/close wt --yes${confirmationState ? ` --state=${confirmationState}` : ''}`,
      createTime: String(Date.now()),
    }, {
      ...(runtimeRoutingAnchor !== rootId ? {
        invocationSessionRouting: { visibleAnchor: rootId, runtimeAnchor: runtimeRoutingAnchor },
      } : {}),
      activeSessions,
      sessionReply: authorizedPersonalOwnerDmAction ? routeSessionReply : deps.sessionReply,
      lastRepoScan,
      getActiveCount: () => activeSessions.size,
    }, larkAppId);
    return { toast: { type: 'success', content: t('cmd.close.worktree_confirm_received', undefined, localeForBot(larkAppId)) } };
  }

  if (value?.action === DISMISS_CONFIRM_ACTION) {
    const loc = localeForBot(larkAppId);
    const chatId = String(value.chat_id ?? '');
    const confirmationState = String(value.confirmation_state ?? '');
    const keepChat = String(value.keep_chat) === 'true';
    if (!chatId || !/^[a-f0-9]{64}$/.test(confirmationState) || !larkAppId || !operatorOpenId) {
      return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, loc) } };
    }
    // The state hash is bound to the invoker; reject others before the card
    // is replaced, so a stray click cannot hide the owner's button.
    if (String(value.invoker_open_id ?? '') !== operatorOpenId) {
      return { toast: { type: 'error', content: t('cmd.close.worktree_confirm_not_invoker', undefined, loc) } };
    }
    // Closing several sessions can outlast the 3s callback window: swap the
    // card first, then run the same path as a typed `/dismiss --confirm=`,
    // which re-checks permission and state and reports into the group.
    return {
      card: { type: 'raw', data: buildDismissSubmittedCard(loc, String(value.ordinary_group) === 'true', keepChat) },
      afterAck: () => handleCommand('/dismiss', chatId, {
        messageId: cardMessageId ?? `dismiss-confirm-${chatId}`,
        rootId: chatId,
        chatId,
        chatType: 'group',
        senderId: operatorOpenId,
        senderType: 'user',
        msgType: 'interactive',
        content: `/dismiss ${keepChat ? '--keep-chat ' : ''}--confirm=${confirmationState}`,
        createTime: String(Date.now()),
      }, {
        activeSessions,
        sessionReply: authorizedPersonalOwnerDmAction ? routeSessionReply : deps.sessionReply,
        lastRepoScan,
        getActiveCount: () => activeSessions.size,
      }, larkAppId),
    };
  }

  if (value?.action === DISMISS_CLEANUP_WT_ACTION) {
    const loc = localeForBot(larkAppId);
    const ids = String(value.job_ids ?? '').split(',');
    if (!larkAppId || !operatorOpenId || ids.length > 20 || !ids.every(id => /^[a-f0-9]{16}$/.test(id))) {
      return { toast: { type: 'warning', content: t('cmd.dismiss.cleanup_expired', undefined, loc) } };
    }
    if (String(value.invoker_open_id ?? '') !== operatorOpenId) {
      return { toast: { type: 'error', content: t('cmd.close.worktree_confirm_not_invoker', undefined, loc) } };
    }
    if (!canOperate(larkAppId, undefined, operatorOpenId)) {
      return { toast: { type: 'error', content: t('daemon.cmd_allowed_users_only', { cmd: '/cleanup-wt' }, loc) } };
    }
    // Same deletion path as `/cleanup-wt <id>`: identity, idleness and the
    // receipt-time fingerprint are re-proven under the worktree lock.
    return {
      card: { type: 'raw', data: buildWorktreeCleanupRunningCard(loc) },
      afterAck: async () => {
        const results = [];
        for (const id of ids) results.push({ id, run: await runWorktreeCleanupJob(larkAppId, id) });
        const chatId = data?.context?.open_chat_id;
        // A callback can update an existing card without proving it is still in the original DM.
        const chatType = cardMessageId
          ? (chatId ? activeSessions.get(sessionKey(chatId, larkAppId))?.chatType : undefined)
          : 'p2p';
        const redact = worktreeNoticeRedacted(larkAppId, chatType, operatorOpenId);
        const cardJson = buildWorktreeCleanupResultCard(results, loc, run => scrubWorktreeCleanupError(
          run,
          (text, ...literalPaths) => redact ? scrubWorktreeNoticeText(larkAppId, text, undefined, loc, literalPaths) : text,
        ));
        const resultCard = scrubWorktreeCardForAudience(
          larkAppId, chatType, operatorOpenId, cardJson, undefined, loc,
          results.flatMap(({ run }) => 'dir' in run ? [run.dir] : []),
        );
        if (cardMessageId) await updateMessage(larkAppId, cardMessageId, resultCard);
        else await sendUserMessage(larkAppId, operatorOpenId, resultCard, 'interactive');
      },
    };
  }

  if (value?.action === 'card_click_turn' && larkAppId) {
    const loc = localeForBot(larkAppId);
    // A reply card's「下一步」row. Its notice is unsigned and only selects the
    // acknowledgement below; turning the bot switch off disables earlier rows.
    const nextStep = value.notice === NEXT_STEP_CLICK_NOTICE;
    if (!deps.cardClickTurn || (nextStep && getBot(larkAppId).config.replyCardNextStep === false)) {
      return { toast: { type: 'error', content: t('card.click_turn.unavailable', undefined, loc) } };
    }
    const accepted = await deps.cardClickTurn({
      larkAppId,
      operatorOpenId,
      operatorUnionId: typeof data?.operator?.union_id === 'string' ? data.operator.union_id : undefined,
      payload: value.payload,
      sig: value.sig,
      callbackChatId: typeof data?.context?.open_chat_id === 'string'
        ? data.context.open_chat_id
        : typeof (data as Record<string, unknown> | undefined)?.open_chat_id === 'string'
          ? (data as Record<string, string>).open_chat_id
          : undefined,
      ...(action?.form_value?.[NEXT_STEP_PROMPT_FIELD] !== undefined
        ? { editedPrompt: action.form_value[NEXT_STEP_PROMPT_FIELD] } : {}),
    });
    if (!accepted.ok) {
      return {
        toast: {
          type: accepted.reason === 'handled' ? 'info' : 'error',
          content: t(cardClickTurnToastKey(accepted.reason), undefined, loc),
        },
      };
    }
    const nextStepSession = nextStep && cardMessageId && accepted.sessionId
      ? [...activeSessions.values()].find(ds => ds.larkAppId === larkAppId
        && ds.session.sessionId === accepted.sessionId && ds.chatId === accepted.chatId) : undefined;
    return {
      toast: { type: 'info', content: t('card.click_turn.pending', undefined, loc) },
      afterAck: async () => {
        const release = nextStepSession && holdNextStepSubmission(nextStepSession, cardMessageId!, nextStepIo);
        let result;
        try { result = await accepted.run(); } catch (err) { release?.(false); throw err; }
        const failed = result && typeof result === 'object' && 'ok' in result && result.ok === false;
        let frozen = false;
        const knownTurnFailures = new Set([
          'stale_next_step', 'expired', 'blocked', 'not_allowed', 'grant_blocked',
          'chat_mismatch', 'quota_denied', 'session_not_found', 'working_dir_mismatch',
          'working_dir_required', 'working_dir_missing', 'chat_type_mismatch',
          'principal_lane', 'cross_principal', 'owner_session', 'assistant_group',
        ]);
        const failureReason = failed && result && typeof result === 'object' && 'reason' in result
          ? String(result.reason) : undefined;
        const failureKey = failureReason && knownTurnFailures.has(failureReason)
          ? cardClickTurnToastKey(failureReason) : 'card.click_turn.delivery_failed';
        if (nextStep && !failed && cardMessageId) {
          try {
            const store = new TurnReplyCardStore(config.session.dataDir);
            const record = store.findByMessageId(larkAppId, cardMessageId);
            if (record && record.chatId === accepted.chatId) {
              if (!nextStepSession || record.sessionId !== accepted.sessionId) throw new Error('Submitted next-step session is no longer active');
              try {
                await updateTurnReplyCard(nextStepSession, record.turnId, { kind: 'next_step_sent', messageId: cardMessageId,
                  payload: value.payload, sig: value.sig, prompt: accepted.prompt ?? '' },
                  async () => { throw new Error('Submitted next step must not create a card'); },
                  { dispatchAttempt: record.dispatchAttempt });
              } finally {
                const next = store.read(record)?.nextStep;
                frozen = next?.sent === true && next.payload === value.payload && next.sig === value.sig;
              }
            } else await serializeCardWrite(cardMessageId, Date.now, async sequence => {
              const json = messageCardContent(await getMessageDetail(larkAppId, cardMessageId, { userCardContent: true }), accepted.chatId);
              const element = json && submittedNextStepElement(json, value.payload, value.sig, accepted.prompt ?? '', loc);
              if (!element) return;
              const cardId = await resolveCardKitId(larkAppId, cardMessageId);
              await replaceCardElement(larkAppId, cardId, NEXT_STEP_ELEMENT_ID, element, sequence,
                `nxs_sent_${sequence}`, cardMessageId);
              frozen = true;
            });
          } catch (err) {
            logger.warn(`[card-click-turn] submitted next-step update failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        // Only forget cleanup after a matching row was actually frozen (or its
        // sent state persisted for PATCH recovery), never after a guard no-op.
        release?.(frozen);
        try {
          if (nextStep && accepted.anchorId) {
            // Stays in the session's own thread, like the reply it came from.
            const notice = failed
              ? t(failureKey, undefined, loc)
              : t('card.next_step.started', { text: nextStepNoticeText(accepted.prompt ?? '') }, loc);
            await routeSessionReply(accepted.anchorId, notice, 'text', larkAppId);
            return;
          }
          const key = failed ? failureKey : 'card.click_turn.started';
          await sendMessage(larkAppId, accepted.chatId, t(key, undefined, loc), 'text');
        } catch (err) {
          logger.warn(`[card-click-turn] ${failed ? 'failure' : 'started'} notice failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    };
  }

  if (isAskCardAction(value?.action) || readDropdownFormButton(action?.name)) {
    return handleAskCardAction(data, { larkAppId });
  }

  if (typeof value?.action === 'string' && value.action.startsWith('oncall_group_form_') && larkAppId) {
    const { handleOncallFormAction } = await import('./oncall-group.js');
    return handleOncallFormAction(data, larkAppId);
  }

  if ((value?.action === 'oncall_group_create' || value?.action === 'oncall_group_forward' || value?.action === 'oncall_group_join') && larkAppId) {
    const { handleOncallGroupAction } = await import('./oncall-group.js');
    return handleOncallGroupAction(data, larkAppId);
  }

  if (isCompletionProposalAction(value?.action) && larkAppId) {
    if (!deps.completionProposalDeps) {
      return { toast: { type: 'error', content: '该后续动作当前不可用，请直接在话题中继续。' } };
    }
    return handleCompletionProposalAction(data, larkAppId, deps.completionProposalDeps);
  }

  if (['feedback_custom_action', 'feedback_submit', 'feedback_reason', 'feedback_comment', 'skill_feedback_submit'].includes(value?.action ?? '') && larkAppId) {
    const { handleSkillFeedbackCardAction } = await import('./skill-feedback-card.js');
    const { getSkillFeedbackStore } = await import('../../services/skill-feedback-store.js');
    const { config } = await import('../../config.js');
    const { handleFeedbackExtensionCard } = await import('../../services/feedback-extension-host.js');
    const extension = await handleFeedbackExtensionCard(data, larkAppId, config.session.dataDir);
    if (extension !== undefined) return extension;
    if (value?.action === 'feedback_custom_action') return { toast: { type: 'error', content: '动作不存在或已失效' } };
    const result = await handleSkillFeedbackCardAction(data, larkAppId, {
      store: await getSkillFeedbackStore(config.session.dataDir),
      loadBaseCard: async (platformMessageId) => {
        const detail = await getMessageDetail(larkAppId, platformMessageId);
        const content = detail?.items?.[0]?.body?.content ?? detail?.body?.content;
        if (typeof content !== 'string') return undefined;
        try {
          const parsed = JSON.parse(content);
          return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
        } catch {
          return undefined;
        }
      },
    });
    const { reconcileOncallReplyCard } = await import('./oncall-group.js');
    for (const key of ['card', 'deferredCard']) if (result?.[key]?.type === 'raw' && result[key].data && data.context?.open_message_id) {
      result[key].data = reconcileOncallReplyCard(larkAppId, data.context.open_message_id, result[key].data);
    }
    return result;
  }

  if (value?.action === TASK_CONSENT_ACTION && larkAppId) {
    const secret = readDispatchReportBindingSecret(config.session.dataDir);
    const ok = secret && await answerDispatchTaskConsent(config.session.dataDir, secret, larkAppId, data);
    return { toast: { type: ok ? 'success' : 'error', content: ok
      ? value.choice === 'approve' ? '已授权本任务' : '已停止本任务的后续授权'
      : '仅发起人可在原话题的有效授权卡上操作。' } };
  }

  if (
    (value?.action === 'codex_notifier_continue' || value?.action === 'codex_notifier_open_app')
    && larkAppId
  ) {
    if (!operatorOpenId) {
      logger.info(`${value.action} blocked because operator identity is missing`);
      return { toast: { type: 'error', content: '只有机器人管理员可以操作此 Codex 任务' } };
    }
    if (!deps.codexNotifierCardAction) {
      return { toast: { type: 'error', content: 'Codex 完成通知处理器未启用' } };
    }
    return deps.codexNotifierCardAction(data, larkAppId);
  }

  if (
    typeof value?.action === 'string' &&
    value.action.startsWith(SCHEDULE_IDENTITY_ACTION_PREFIX) &&
    larkAppId
  ) {
    if (!deps.scheduleIdentityClaimCardAction) {
      return { toast: { type: 'error', content: t('scheduler.claim.toast_unsupported', undefined, localeForBot(larkAppId)) } };
    }
    return deps.scheduleIdentityClaimCardAction(data, larkAppId);
  }

  if (
    typeof value?.action === 'string' &&
    value.action.startsWith('vc_meeting_') &&
    larkAppId
  ) {
    if (!deps.vcMeetingCardAction) {
      return { toast: { type: 'error', content: '会议监听处理器未启用' } };
    }
    return deps.vcMeetingCardAction(data, larkAppId);
  }

  // The session-tag handler validates nonce, card id, and owner/operator rights.
  if (typeof value?.action === 'string' && SESSION_TAG_ACTIONS.has(value.action)) {
    return handleSessionTagCardAction(
      { value, option: action?.option, operatorOpenId, operatorUnionId: data?.operator?.union_id, larkAppId, cardMessageId },
      {
        activeSessions,
        canOperate,
        // submit must see the same live directory as the options command
        // (ds.workingDir first, then bot default / $HOME fallback), never the
        // raw persisted session.workingDir.
        workingDir: session => {
          for (const ds of activeSessions.values()) {
            if (ds.session.sessionId === session.sessionId) return getSessionWorkingDir(ds);
          }
          return getSessionWorkingDir({ workingDir: session.workingDir, larkAppId: session.larkAppId } as DaemonSession);
        },
      },
    );
  }

  // Dashboard / Issue Board callbacks dispatch before session lookup. They do not
  // require an active DaemonSession and use dashboard-internal Route B endpoints.
  // 前缀 → handler 的分发表（含各前缀的说明）见 card-action-routes.ts。
  if (larkAppId) {
    const prefixRoute = findCardPrefixRoute(value?.action, larkAppId);
    if (prefixRoute) return prefixRoute.handle(data, larkAppId);
  }

  // ─── /relay picker: state-changing actions (select / page / search) ────
  // These three actions all re-render the picker card with updated state:
  //   • relay_select — user clicked a session card → set as selectedSessionId
  //   • relay_page   — user clicked prev/next page → bump page index
  //   • relay_search — user submitted the search form → apply new query (reset page)
  //
  // The card is stateless on the Lark side, so each callback value carries
  // the FULL state (search / page / selected / target_chat_id / root_id);
  // we just compute the new state from the action and re-render.
  if (value?.action && larkAppId && ['relay_select', 'relay_page', 'relay_search'].includes(value.action as string)) {
    const loc = localeForBot(larkAppId);
    const targetChatId = value.target_chat_id;
    const targetRootId = value.root_id;
    // root_id IS the relay target anchor (chatId for chat-scope, 话题 root for
    // thread-scope). target_scope tells the confirm/re-render which it is;
    // target_chat_type (group | p2p) rides along so confirm can flip the
    // session's chatType for DM targets. Default 'group' covers legacy cards.
    const targetScope = (value.target_scope as 'thread' | 'chat') ?? 'chat';
    const targetChatType = (value.target_chat_type as 'group' | 'p2p') ?? 'group';
    const cardVisibility = (value.visibility as 'private' | 'public') ?? 'public';
    const invokerOpenId = value.invoker_open_id as string | undefined;
    if (!targetChatId || !targetRootId || !operatorOpenId) {
      return { toast: { type: 'error', content: t('card.relay.toast_failed', { error: 'missing_value' }, loc) } };
    }
    // Picker is owner-only: only the user who summoned it may flip pages,
    // search, or select. Otherwise A's invocation in a shared chat could be
    // silently swapped to C's session list when C clicks a button. Cards
    // built before this guard was deployed lack invoker_open_id — we let
    // them through (legacy) rather than break in-flight pickers; new cards
    // are protected from the moment they're rendered.
    if (invokerOpenId && invokerOpenId !== operatorOpenId) {
      return { toast: { type: 'error', content: t('card.relay.toast_not_invoker', undefined, loc) } };
    }

    // Reconstruct the next state from the action.
    const carriedSearch = (value.search as string) ?? '';
    const carriedPage = Number(value.page ?? 0) || 0;
    const carriedSelected = (value.selected as string) ?? '';

    let nextSearch = carriedSearch;
    let nextPage = carriedPage;
    let nextSelected: string | undefined = carriedSelected || undefined;

    if (value.action === 'relay_search') {
      // v2 input fires `behaviors[].callback` directly — the typed text
      // arrives as action.input_value (NOT form_value), since we're no
      // longer wrapping the input in a form. Reset page on new search.
      nextSearch = String((action as any)?.input_value ?? '').trim();
      nextPage = 0;
      // Don't carry over the selection on a new search — the selected entry
      // may not match the new filter, and even if it does, "I just searched
      // for something else" implies the user is changing what they want.
      nextSelected = undefined;
    } else if (value.action === 'relay_page') {
      nextPage = Number(value.page ?? 0) || 0;
    } else if (value.action === 'relay_select') {
      nextSelected = value.session_id;
    }

    // Exclude by the target ANCHOR (root_id), not chatId — keeps 同群 other-
    // topic sessions in the candidate list on re-render, matching初次渲染.
    const { collectRelayPickerEntries } = await import('../../services/relay-picker.js');
    const entries = await collectRelayPickerEntries(activeSessions, larkAppId, targetRootId, operatorOpenId);
    const { buildRelayPickerCard } = await import('./card-builder.js');
    const cardJson = buildRelayPickerCard(
      entries,
      targetChatId,
      targetRootId,
      // Preserve the original invoker so the re-rendered card stays bound
      // to them. Fall back to operatorOpenId for legacy cards rendered
      // before invoker_open_id was added (shouldn't normally happen since
      // the check above already lets legacy through, but a render needs a
      // string regardless).
      invokerOpenId ?? operatorOpenId,
      loc,
      {
        selectedSessionId: nextSelected,
        searchQuery: nextSearch,
        page: nextPage,
      },
      targetScope,
      targetChatType,
      cardVisibility,
    );
    // ── Private (ephemeral) picker: delete-then-resend ────────────────────
    // Ephemeral cards CANNOT be PATCH-updated (Feishu legacy interface), so we
    // can't return a body for the dispatcher to patch in place. Instead delete
    // the clicked card and resend a fresh ephemeral one carrying the new state
    // — the same send→interact→delete→resend pattern Feishu documents for
    // ephemeral flows. Resend FIRST, then delete the old one, so a resend
    // failure doesn't leave the user with no card at all. The toast keeps the
    // callback response non-empty (returning {} would make Lark show nothing).
    if (cardVisibility === 'private') {
      const { sendEphemeralCard, deleteEphemeralCard } = await import('./client.js');
      try {
        await sendEphemeralCard(larkAppId, targetChatId, invokerOpenId ?? operatorOpenId, cardJson);
        if (cardMessageId) {
          await deleteEphemeralCard(larkAppId, cardMessageId).catch(() => { /* stale card lingering is cosmetic */ });
        }
        // No card body returned — the replacement is already sent. An empty
        // response is fine here (the new ephemeral card is the user-visible
        // result); a toast would double up with the freshly-rendered card.
        return;
      } catch (err) {
        logger.warn(`[card-action] relay private picker re-render failed (${err instanceof Error ? err.message : err}); leaving old card in place`);
        return { toast: { type: 'error', content: t('card.relay.toast_failed', { error: 'ephemeral_refresh_failed' }, loc) } };
      }
    }
    // Return an updated card body — event-dispatcher wraps this as
    // { card: { type: 'raw', data: <body> } } so Lark patches the picker
    // in place rather than appending a new message.
    return JSON.parse(cardJson);
  }

  // ─── /quote picker: re-render actions (select / page / search) ────────
  // Same stateless-card contract as the /relay picker above: every callback
  // value carries the full state, so we recompute it from the action and
  // re-render. The 话题 list itself is re-scanned each time rather than
  // cached — a 话题 that received a message since the card was rendered
  // should sort up, and a scan is one API call.
  if (value?.action && larkAppId && ['quote_select', 'quote_page', 'quote_search'].includes(value.action as string)) {
    const loc = localeForBot(larkAppId);
    const chatId = value.chat_id as string | undefined;
    const rootId = value.root_id as string | undefined;
    const invokerOpenId = value.invoker_open_id as string | undefined;
    if (!chatId || !rootId || !operatorOpenId) {
      return { toast: { type: 'error', content: t('card.quote.toast_failed', { error: 'missing_value' }, loc) } };
    }
    if (invokerOpenId && invokerOpenId !== operatorOpenId) {
      return { toast: { type: 'error', content: t('card.quote.toast_not_invoker', undefined, loc) } };
    }

    let nextSearch = (value.search as string) ?? '';
    let nextPage = Number(value.page ?? 0) || 0;
    let nextSelected: string | undefined = (value.selected as string) || undefined;
    if (value.action === 'quote_search') {
      nextSearch = String((action as any)?.input_value ?? '').trim();
      nextPage = 0;
      // A new search means the user changed their mind about what they want;
      // carrying the old selection forward would leave a confirm button
      // pointing at a 话题 that may not even be in the new result set.
      nextSelected = undefined;
    } else if (value.action === 'quote_page') {
      nextPage = Number(value.page ?? 0) || 0;
    } else if (value.action === 'quote_select') {
      nextSelected = value.container_id as string;
    }

    const { collectQuoteTopics } = await import('../../services/quote-topic-picker.js');
    const { buildQuotePickerCard } = await import('./card-builder.js');
    // Re-use the exclusion the first render computed. Recomputing it here
    // would silently narrow it: this path only has `root_id`, not the
    // invoking message's `thread_id`, so a real 话题 would reappear in its own
    // picker after the first click.
    const excludeIds = (value.exclude_ids as string) ?? '';
    let topics;
    try {
      topics = await collectQuoteTopics(larkAppId, chatId, excludeIds ? excludeIds.split(',') : []);
    } catch (err) {
      return { toast: { type: 'error', content: t('card.quote.toast_failed', { error: err instanceof Error ? err.message : String(err) }, loc) } };
    }
    const cardJson = buildQuotePickerCard(
      topics, chatId, rootId,
      invokerOpenId ?? operatorOpenId,
      loc,
      { selectedContainerId: nextSelected, searchQuery: nextSearch, page: nextPage },
      (value.follow_up as string) ?? '',
      (value.visibility as 'private' | 'public') ?? 'public',
      excludeIds,
      value.session_id as string | undefined,
    );
    return JSON.parse(cardJson);
  }

  // ─── /quote picker: confirm — read the 话题 into the session ───────────
  if (value?.action === 'quote_confirm' && larkAppId) {
    const loc = localeForBot(larkAppId);
    const chatId = value.chat_id as string | undefined;
    const rootId = value.root_id as string | undefined;
    const containerId = value.container_id as string | undefined;
    const containerKind = (value.container_kind as 'thread' | 'root') ?? 'thread';
    const topicTitle = (value.title as string) || containerId || '';
    const invokerOpenId = value.invoker_open_id as string | undefined;
    if (!chatId || !rootId || !containerId) {
      return { toast: { type: 'error', content: t('card.quote.toast_failed', { error: 'missing_value' }, loc) } };
    }
    // Invoker pin, fail-closed. A missing operator must be refused, not waved
    // through: the re-render branch already requires `operatorOpenId`, and this
    // is the branch that actually triggers a CLI turn, so it cannot be the
    // laxer of the two.
    if (!operatorOpenId || (invokerOpenId && invokerOpenId !== operatorOpenId)) {
      return { toast: { type: 'error', content: t('card.quote.toast_not_invoker', undefined, loc) } };
    }
    const ds = getSessionByCardSourceIdentity(
      activeSessions,
      rootId,
      larkAppId,
      value.session_id as string | undefined,
      'quote_confirm',
    );
    if (!ds) {
      return { toast: { type: 'error', content: t('card.quote.toast_no_session', undefined, loc) } };
    }
    // Re-check permission AT CLICK TIME. The repo's invariant is that every card
    // action able to trigger a CLI turn re-evaluates authorization on click
    // (`voice_summary` below is the pattern) — and this branch reaches
    // `sendWorkerInput` / `forkWorker`. Without it, authorization revoked between
    // summoning the picker and clicking confirm would still go through, within
    // the follow-up token's 30-minute lifetime.
    //
    // Listing 'quote_confirm' in SENSITIVE_CARD_ACTIONS (card-action-routes.ts) does NOT
    // cover this: every exit of this branch returns, so control never reaches
    // that check. The entry looked like a gate while being unreachable — worse
    // than a known gap, because a reader assumes it is enforced. It is kept
    // there only so a future refactor that moves this branch below the check
    // inherits the gate.
    //
    // Same predicate as the command entry, not a bare `canOperate`:
    // `canRunDaemonCommand` = canOperate ∪ (cmd ∈ canTalkDaemonCommands && canTalk),
    // and `/quote` is eligible for that list, so an owner may hand it to
    // talk-only users. A hard `canOperate` here would let such a bot render the
    // picker and then refuse every confirm — worse than today.
    //   • union_id → undefined: card callbacks don't carry one; the team-trust
    //     leg then declines, which is the fail-closed direction.
    //   • ds.chatType → MUST be passed: per canRunDaemonCommand's contract the
    //     p2pOpen leg is inert when chatType is omitted, so omitting it would
    //     reproduce the same "renders but never confirms" failure for p2pOpen
    //     bots in DMs. `chatType` is a required DaemonSession field and `ds` is
    //     already in hand.
    if (!canRunDaemonCommand(
      larkAppId, ds.chatId, operatorOpenId,
      /*senderUnionId*/ undefined, '/quote',
      /*memberUnionId*/ undefined, ds.chatType,
    )) {
      logger.info(`[${tag(ds)}] quote_confirm blocked for unauthorized user: ${operatorOpenId}`);
      return { toast: { type: 'warning', content: t('card.quote.toast_need_auth', undefined, loc) } };
    }
    // Refuse while the worker is mid-turn. Injecting now would either be
    // dropped by the worker or queue behind the running turn and surface much
    // later with no visible connection to this click — both read as "the
    // button did nothing".
    const busy = !!ds.worker && !ds.worker.killed
      && ds.lastScreenStatus !== 'idle' && ds.lastScreenStatus !== 'limited';
    if (busy) {
      return { toast: { type: 'warning', content: t('card.quote.toast_busy', undefined, loc) } };
    }
    // Protected-state gate, BEFORE the fetch and before the follow-up token is
    // consumed. The busy check above only reads `worker` + `lastScreenStatus`,
    // and every protected mutation state (pendingRepoSetup / queued activation
    // tail / queued backlog / an open Codex-App ledger) looks *idle* in both of
    // those fields — so without this a click during one of them would reach the
    // cold-fork branch, be refused there, and still report success.
    // Same gate retry_last_task / retry_turn / voice_summary put in front of
    // their own fork paths.
    if ((!ds.worker || ds.worker.killed) && hasProtectedSessionMutationOwnership(ds)) {
      return { toast: { type: 'warning', content: t('card.quote.toast_busy', undefined, loc) } };
    }

    const { listMessagesByThreadId, listThreadMessages } = await import('./client.js');
    const { createMessageListPartialRecovery } = await import('./message-list-recovery.js');
    const { renderQuoteTranscript, QUOTE_TRANSCRIPT_MAX_MESSAGES } = await import('../../services/quote-transcript.js');
    const { claimQuoteFollowUp } = await import('../../services/quote-topic-picker.js');

    // Atomically reserve any parked follow-up token BEFORE issuing async Lark
    // reads so concurrent clicks (including across different cards or direct
    // handleCardAction invocations) never double-inject or degrade to two-round
    // mode. Read failures, empty renders, or worker refusals release the claim
    // in `finally` so the user can still retry.
    const followUpToken = typeof value.follow_up === 'string' && value.follow_up.trim()
      ? value.follow_up.trim()
      : undefined;
    let followUpClaim: Extract<ReturnType<typeof claimQuoteFollowUp>, { status: 'claimed' }> | undefined;
    if (followUpToken) {
      const claimResult = claimQuoteFollowUp(followUpToken, {
        larkAppId,
        sessionId: ds.session.sessionId,
        invokerOpenId: operatorOpenId,
      });
      if (claimResult.status === 'mismatch') {
        return {
          toast: {
            type: 'error',
            content: t(
              claimResult.reason === 'invoker' ? 'card.quote.toast_not_invoker' : 'card.quote.toast_no_session',
              undefined,
              loc,
            ),
          },
        };
      }
      if (claimResult.status === 'in_flight') {
        return { toast: { type: 'warning', content: t('card.quote.toast_busy', undefined, loc) } };
      }
      if (claimResult.status === 'consumed') {
        return { toast: { type: 'warning', content: t('card.quote.toast_already_submitted', undefined, loc) } };
      }
      if (claimResult.status === 'claimed') {
        followUpClaim = claimResult;
      }
    }

    let followUpCommitted = false;
    let transcript: ReturnType<typeof renderQuoteTranscript>;
    let turnId: string;
    let cliInput: ReturnType<typeof import('../../core/session-manager.js').buildFollowUpCliInput>;
    try {
      // Ask for one more than we render. That extra item is a HAS-MORE probe, not
      // a count: if it comes back full we know the 话题 is longer than the cap but
      // NOT by how much, so the renderer must not print a total (see fetchCapped).
      const fetchLimit = QUOTE_TRANSCRIPT_MAX_MESSAGES + 1;
      const partialRecovery = createMessageListPartialRecovery();
      let raw: any[];
      try {
        // A thread container is addressed directly by its omt_ id; a 普通群
        // reply chain has no thread and is walked by its root message instead.
        raw = containerKind === 'thread'
          ? await listMessagesByThreadId(larkAppId, containerId, fetchLimit, { partialRecovery, expectedChatId: ds.chatId })
          : await listThreadMessages(larkAppId, ds.chatId, containerId, fetchLimit, { partialRecovery, rootResolveTimeoutMs: 3_000 });
      } catch (err) {
        logger.warn(`[${tag(ds)}] /quote read failed: ${err instanceof Error ? err.message : err}`);
        return { toast: { type: 'error', content: t('card.quote.toast_failed', { error: err instanceof Error ? err.message : String(err) }, loc) } };
      }
      transcript = renderQuoteTranscript(raw, topicTitle, followUpClaim?.text, raw.length >= fetchLimit, larkAppId, partialRecovery.gap);
      if (transcript.rendered === 0) {
        if (partialRecovery.gap) {
          return { toast: { type: 'error', content: t('card.quote.toast_failed', { error: partialRecovery.gap.reason }, loc) } };
        }
        return { toast: { type: 'warning', content: t('card.quote.toast_empty_topic', undefined, loc) } };
      }

      const busyAfterRead = !!ds.worker && !ds.worker.killed
        && ds.lastScreenStatus !== 'idle' && ds.lastScreenStatus !== 'limited';
      if (busyAfterRead || ((!ds.worker || ds.worker.killed) && hasProtectedSessionMutationOwnership(ds))) {
        return { toast: { type: 'warning', content: t('card.quote.toast_busy', undefined, loc) } };
      }

      const { buildFollowUpCliInput } = await import('../../core/session-manager.js');
      turnId = cardMessageId ?? `quote-${Date.now()}`;
      cliInput = buildFollowUpCliInput(transcript.text, ds.session.sessionId, {
        isAdoptMode: false,
        cliId: ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId,
        cliPathOverride: ds.session.cliLaunchSnapshot?.cliPathOverride ?? ds.session.cliPathOverride,
        locale: loc,
        larkAppId,
        chatId: ds.chatId,
        whiteboardId: ds.session.whiteboardId,
        sessionBackendType: ds.session.backendType,
        promptInjection: sessionPromptInjection(ds),
        turnId,
      });
      let accepted = false;
      try {
        if (ds.worker && !ds.worker.killed) accepted = sendWorkerInput(ds, cliInput, turnId);
        else accepted = forkManualTurn(ds, cliInput, turnId, forkWorker);
      } catch (err) {
        logger.warn(`[${tag(ds)}] /quote injection threw: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!accepted) {
        return { toast: { type: 'error', content: t('card.quote.toast_busy', undefined, loc) } };
      }
      // Commit the reserved follow-up ONLY after the worker actually accepted
      // the turn so retries after read failure or refusal preserve it while
      // late duplicate clicks cannot re-inject or degrade.
      followUpClaim?.commit();
      followUpCommitted = true;
    } finally {
      if (followUpClaim && !followUpCommitted) {
        followUpClaim.release();
      }
    }
    // The picker can deliver search/page/select and confirm on ONE messageId.
    // Preserve the exact confirmed interaction; all earlier captures stay
    // unbound and cannot replace its grant. The later origin publication binds it.
    rememberHostedTurnSource(ds, turnId, hostedIngressTurnSourceRef());
    // Turn bookkeeping — the same set retry_last_task arms. Without it this
    // injected turn is invisible to the card lifecycle: no fresh streaming card
    // (the first screen_update PATCHes the PREVIOUS turn's card), a stale
    // currentTurnTitle in the card and dashboard, and `retry_last_task` would
    // replay whatever ran before the quote.
    //
    // rememberLastCliInput is load-bearing beyond `lastCliInput`: it is the ONLY
    // place in the repo that clears `suppressRecoveryCard`, the flag a
    // post-restart recovered session carries to stay quiet. A session that is
    // only ever driven through /quote would keep that flag forever — final text
    // answers still arrive, but its streaming card is permanently dead with no
    // visible cause and no way for the user to revive it.
    rememberLastCliInput(ds, transcript.text, cliInput, turnId);
    ds.lastScreenStatus = 'working';
    advancePendingStreamingCardTurn(ds);
    ds.currentTurnId = turnId;
    // Like beginNewTurn: the previous turn's「下一步」row and「本轮回顾」panel are retired.
    noteReplyCardTurnStarted(ds, turnId);
    ds.currentTurnTitle = topicTitle.slice(0, 50);
    ds.currentImageKey = undefined;
    persistStreamCardState(ds);
    logger.info(`[${tag(ds)}] /quote injected topic ${containerId} (${transcript.rendered} msgs, dropped ${transcript.dropped}${transcript.totalUnknown ? ', total unknown' : ''})`);
    // Replace the picker with a plain receipt. Leaving the card live would
    // invite a second click that re-injects the same transcript.
    //
    // Three receipts, not two: when the fetch itself was capped the real total
    // is unknown, and the "共 N 条" wording would state a number derived from
    // the fetch limit. A confident wrong number is believed more readily than
    // an admitted unknown.
    await sessionReply(
      rootId,
      transcript.partial
        ? t('cmd.quote.injected_partial', {
            title: topicTitle,
            count: transcript.rendered,
          }, loc)
        : transcript.totalUnknown
          ? t('cmd.quote.injected_truncated_unknown', {
              title: topicTitle,
              count: transcript.rendered,
            }, loc)
          : transcript.dropped === 0
            ? t('cmd.quote.injected', { title: topicTitle, count: transcript.rendered }, loc)
            : t('cmd.quote.injected_truncated', {
                title: topicTitle,
                total: transcript.rendered + transcript.dropped,
                count: transcript.rendered,
                dropped: transcript.dropped,
              }, loc),
    );
    if (cardMessageId) deleteMessage(larkAppId, cardMessageId);
    return;
  }

  // ─── /g 建群卡片：下拉选目录和群类型（记录在表单内存态） / 提交建群 ──────────────
  if (larkAppId && (value?.action === GROUP_CREATE_DIR_ACTION || value?.action === GROUP_CREATE_MODE_ACTION || value?.action === GROUP_CREATE_SUBMIT_ACTION)) {
    const loc = localeForBot(larkAppId);
    const opened = getGroupCreateForm(value.form, operatorOpenId);
    if (!opened.ok) {
      return { toast: { type: 'error', content: t(`card.group_create.${opened.reason}`, undefined, loc) } };
    }
    const { form } = opened;
    // Re-run the live command-entry permission gate on every interaction. The
    // owner id stored when the card opened is historical: within the 30-min
    // TTL the user may have lost allowedUsers / entered blockedUsers / become
    // restrictGrantCommands-blocked, and a forwarded card must not let them
    // create groups, invite bots or worktrees anyway.
    // humanCanRunDaemonCommand is the exact command-entry pair for a caller
    // without a real inbound message: grantCommandRestriction (restrictGrantCommands
    // on chat/global-grant users) FIRST, then canRunDaemonCommand. The command
    // token is the one that opened the card (`/g` or `/group`) so a bot that
    // allows only one spelling still authorizes correctly. Card callbacks carry
    // no union_id, so that leg stays fail-closed; an empty open_id cannot pass.
    if (!humanCanRunDaemonCommand(
      larkAppId, form.sourceChatId, operatorOpenId ?? '',
      undefined, form.sourceCommand, form.sourceChatType,
    )) {
      logger.info(`[group-create-card] blocked card action for unauthorized operator: ${operatorOpenId}`);
      return { toast: { type: 'error', content: t('card.group_create.need_auth', undefined, loc) } };
    }
    const callbackChatType = data?.context?.open_chat_id === form.sourceChatId ? form.sourceChatType : undefined;
    const scrubFor = (chatType: typeof callbackChatType) => (text: string, ...literalPaths: Array<string | undefined>) =>
      worktreeNoticeRedacted(larkAppId, chatType, operatorOpenId)
        ? scrubWorktreeNoticeText(larkAppId, text, undefined, loc, literalPaths)
        : text;
    const scrubCallback = scrubFor(callbackChatType);
    if (value.action === GROUP_CREATE_DIR_ACTION) {
      const raw = typeof action?.option === 'string' ? action.option.trim() : '';
      const dir = validateWorkingDir(raw, loc);
      if (!dir.ok) return { toast: { type: 'error', content: scrubCallback(dir.error, dir.path) } };
      selectGroupCreateDir(form, dir.resolvedPath);
      return { toast: { type: 'success', content: t('card.group_create.dir_selected', { dir: scrubCallback(dir.resolvedPath, dir.resolvedPath) }, loc) } };
    }
    if (value.action === GROUP_CREATE_MODE_ACTION) {
      const mode = action?.option;
      if (mode !== 'group' && mode !== 'topic') {
        return { toast: { type: 'error', content: t('card.group_create.mode_invalid', undefined, loc) } };
      }
      selectGroupCreateMode(form, mode);
      return { toast: { type: 'success', content: t(`card.group_create.mode_${mode}`, undefined, loc) } };
    }
    const fv: Record<string, unknown> = (action as any)?.form_value ?? {};
    const name = String(fv.group_name ?? '').trim();
    const typedDir = String(fv.group_dir ?? '').trim();
    let workingDir = form.selectedDir;
    if (typedDir) {
      const dir = validateWorkingDir(typedDir, loc);
      if (!dir.ok) return { toast: { type: 'error', content: scrubCallback(dir.error, dir.path) } };
      workingDir = dir.resolvedPath;
    }
    const branch = String(fv.group_branch ?? '').trim();
    // Synchronous pre-checks happen before claiming so a rejected submit keeps
    // the form open for correction.
    if (branch && !workingDir) {
      return { toast: { type: 'error', content: t('card.group_create.repo_required', undefined, loc) } };
    }
    // Atomic claim BEFORE the async branch validation: concurrent submits have
    // distinct event ids and both reach this point; only the claimant that
    // actually removes the form may build an afterAck (single createSlashGroup).
    if (!claimGroupCreateForm(form)) {
      return { toast: { type: 'error', content: t('card.group_create.expired', undefined, loc) } };
    }
    if (branch) {
      let branchOk = true;
      try {
        branchOk = await isValidBranchName(branch);
      } catch (err) {
        releaseGroupCreateForm(form);
        throw err;
      }
      if (!branchOk) {
        releaseGroupCreateForm(form);
        return { toast: { type: 'error', content: t('daemon.topic_header_branch_invalid', { arg: branch }, loc) } };
      }
    }
    return {
      toast: { type: 'info', content: t('card.group_create.creating', undefined, loc) },
      afterAck: async () => {
        const created = await createSlashGroup({
          creatorAppId: form.creatorAppId,
          senderOpenId: form.senderOpenId,
          groupArgs: {
            ...form.groupArgs,
            name,
            body: name,
            workingDir,
            branch: branch || undefined,
          },
          larkAppIdsForGroup: form.larkAppIdsForGroup,
          appIdToName: new Map(Object.entries(form.appIdToName)),
          loc,
          chatMode: form.chatMode,
          logTag: 'group-create-card',
        });
        // A v1 form card cannot be patched into another card, so the result goes
        // out as a new card where `/g` was sent and the used form is withdrawn
        // after the callback ACK. If the card cannot be sent, keep the form and
        // fall back to the text receipt under it.
        try {
          const card = buildGroupCreatedCard(created, loc, scrubFor(form.sourceChatType));
          await sessionReply(form.rootId, card, 'interactive');
          deferRepoCardWithdraw(larkAppId, cardMessageId);
        } catch (err) {
          logger.warn(`[group-create-card] result card failed: ${err instanceof Error ? err.message : String(err)}`);
          if (cardMessageId) {
            try {
              const text = slashGroupReceiptText(created, loc, scrubCallback);
              await replyMessage(larkAppId, cardMessageId, text, 'text', false);
            }
            catch (replyErr) { logger.warn(`[group-create-card] receipt reply failed: ${replyErr instanceof Error ? replyErr.message : String(replyErr)}`); }
          }
        }
      },
    };
  }

  // ─── /botconfig 交互卡片：切换布尔开关 / 选择 cli·model·lang / 编辑自由输入项 ──
  const CONFIG_CARD_ACTIONS = [
    'config_toggle', 'config_set', 'models_default_pick', 'models_default_effort_pick', 'config_quota', 'config_quota_open',
    'config_quota_save', 'config_text_open', 'config_text_save',
  ];
  if (value?.action && larkAppId && CONFIG_CARD_ACTIONS.includes(value.action)) {
    // 卡片携带的渲染语言（`/botconfig en` 的覆盖）优先；缺省回落 bot 默认。
    const vLoc = (value as any)?.loc;
    const loc = isLocale(vLoc) ? vLoc : localeForBot(larkAppId);
    let cbot;
    try { cbot = getBot(larkAppId); } catch { return { toast: { type: 'error', content: t('cmd.config.no_bot', undefined, loc) } }; }
    // 严格 owner/allowlist 闸（与文字版 /botconfig 同口径）：拒开放模式 + 非 admin。
    const admins = cbot.resolvedAllowedUsers;
    if (admins.length === 0 || !operatorOpenId || !admins.includes(operatorOpenId)) {
      return { toast: { type: 'error', content: t('cmd.config.not_admin', undefined, loc) } };
    }
    const effortPicker = value.action === 'models_default_effort_pick';
    const defaultPicker = value.action === 'models_default_pick' || effortPicker;
    if (defaultPicker && value.lark_app_id !== larkAppId) {
      return { toast: { type: 'error', content: t('cmd.config.no_bot', undefined, loc) } };
    }
    if (defaultPicker && !botAcceptsLaunchModel(cbot.config)) {
      return { toast: { type: 'warning', content: t('card.models.default_unsupported', undefined, loc) } };
    }
    if (defaultPicker && value.selection_key !== defaultModelSelectionKey(larkAppId)) {
      return { toast: { type: 'warning', content: t('card.models.changed', undefined, loc) } };
    }
    // 卡片渲染后 cliConfigDir 可能已被切换（卡片候选来自旧配置目录账户边界）；
    // 卡片值携带渲染时的目录代际，不一致时拒绝落盘并提示重开卡片。
    if (defaultPicker) {
      const cardCliConfigDir = typeof (value as any).cli_config_dir === 'string' ? (value as any).cli_config_dir : '';
      if (cardCliConfigDir !== (cbot.config.cliConfigDir ?? '')) {
        return { toast: { type: 'warning', content: t('card.models.changed', undefined, loc) } };
      }
    }
    if (effortPicker && value.expected_model !== (cbot.config.model?.trim() || '')) {
      return { toast: { type: 'warning', content: t('card.models.changed', undefined, loc) } };
    }
    // R16：严格名单与 settings 代际身份不在此处预取——旧实现对每次
    // models_default_pick（含 __unset__ 清除）都先跑完整 defaultModelPickerData
    // （可能触发 3s 端点探测，超过卡片同步 ACK ~2.5s）。改为在解析到具体模型
    // 值后用 readClaudeReplaceCatalogue 做一次本地 settings 快照读取（见 raw 分支）。
    let strictPickerModels: readonly string[] | undefined;
    let strictConfigIdentity: string | undefined;
    // ttadk 网关 bot 用 ttadk 网关模型候选（glm-5.1…），非底层适配器的 opus/gpt-5
    // （否则被 worker 注入成 `ttadk -m opus` 用错模型启动失败）；CoCo 无候选。
    const modelChoicesFor = (bot: ReturnType<typeof getBot>) => {
      const ttadkChoices = ttadkConfigModelChoices(bot.config.wrapperCli);
      if (ttadkChoices !== null) return ttadkChoices;
      try { return createCliAdapterSync(bot.config.cliId, bot.config.cliPathOverride).modelChoices ?? []; } catch { return []; }
    };
    const modelChoices = modelChoicesFor(cbot);
    const reRender = async () => {
      if (defaultPicker) {
        const refreshKey = defaultModelSelectionKey(larkAppId);
        const pickerData = await defaultModelPickerData(larkAppId);
        if (!pickerData) return {};
        const { models, load, customModelsOnly, cliConfigDir: dataCliConfigDir, replaceBuiltIn } = pickerData;
        const current = getBot(larkAppId);
        if (defaultModelSelectionKey(larkAppId) !== refreshKey || !botAcceptsLaunchModel(current.config)
          || !current.resolvedAllowedUsers.includes(operatorOpenId)) return {};
        // 数据代际与当前配置目录不一致（加载返回后目录又被切换）时不重渲染卡片，
        // 避免旧目录选项盖上新目录的 cli_config_dir。
        if (dataCliConfigDir !== (current.config.cliConfigDir ?? '')) return {};
        // 完整代际（启动器身份/当前默认模型/自定义列表/环境指纹等）在数据返回后
        // 又变化时同样不重渲染，避免把跨代候选盖到新卡片上（Kimi R2 P1/P2）。
        if (pickerData.generation !== defaultPickerGeneration(larkAppId, current.config)) return {};
        return { card: { type: 'raw' as const, data: JSON.parse(buildDefaultModelPickerCard(larkAppId, models, current.config.model, loc,
          refreshKey, { cliId: current.config.cliId, effort: current.config.reasoningEffort }, load, customModelsOnly,
          current.config.cliConfigDir ?? '', replaceBuiltIn, pickerData.modelLabels)) } };
      }
      const d = getConfigCardData(larkAppId, modelChoicesFor(getBot(larkAppId)));
      return d ? { card: { type: 'raw' as const, data: JSON.parse(buildConfigCard(d, loc)) } } : {};
    };
    // 「文本设置」子卡：点主卡按钮 → **私信新发**一张含输入框的子卡（v1 form 须新发、
    // 不能 patch，否则空卡）。子卡每个字段一个 form，保存即写、回 toast、卡片保持
    // （不回 card → 不 patch，避免 form 重渲染异常）。
    if (value.action === 'config_text_open') {
      const d = getConfigCardData(larkAppId, modelChoices);
      if (!d) return { toast: { type: 'error', content: t('cmd.config.no_bot', undefined, loc) } };
      try {
        await sendUserMessage(larkAppId, operatorOpenId!, buildConfigTextCard(d, loc), 'interactive');
        return { toast: { type: 'success', content: t('card.config.text_sent', undefined, loc) } };
      } catch {
        return { toast: { type: 'error', content: t('card.config.text_send_fail', undefined, loc) } };
      }
    }
    if (value.action === 'config_text_save') {
      const fk = (value as any)?.field as string | undefined;
      const fv: Record<string, string> = (action as any)?.form_value ?? {};
      const raw = String((fk ? fv[fk] : '') ?? '').trim();
      if (fk === 'teamRole') {
        // writeTeamRoleFile truncates by UTF-8 byte length (MAX_ROLE_BYTES); do
        // not pre-slice by JS char count here (would mis-cut CJK).
        if (raw) writeTeamRoleFile(larkAppId, raw); else deleteTeamRoleFile(larkAppId);
        logger.info(`[config:${larkAppId}] team role ${raw ? 'set' : 'cleared'} via card`);
        return { toast: { type: 'success', content: t('card.config.text_saved', undefined, loc) } };
      }
      const spec = fk ? findConfigField(fk) : undefined;
      if (!spec) return { toast: { type: 'error', content: t('cmd.config.unknown_field', { field: fk ?? '?', fields: '' }, loc) } };
      // 留空 = 清除；非空一律过 coerceConfigValue 按 kind 归一化/校验（stringList
      // 拆数组、string 执行 maxLen 等 spec 约束），与 /config 文字入口、dashboard
      // PUT 同一校验点，避免卡片入口绕过。
      let valueToApply: string | string[] | null;
      if (!raw) {
        valueToApply = null;
      } else {
        const coerced = coerceConfigValue(spec, raw);
        if (!coerced.ok) return { toast: { type: 'error', content: t('cmd.config.write_failed', { reason: coerced.reason }, loc) } };
        // 文本子卡只承载 string / stringList 字段；narrow 给 applyConfigField。
        valueToApply = coerced.value as string | string[];
      }
      const r = await applyConfigField(larkAppId, spec, valueToApply);
      if (!r.ok) {
        const failure = configWriteFailureText(spec, r.reason, loc);
        return { toast: { type: failure.actionable ? 'warning' : 'error', content: failure.text } };
      }
      logger.info(`[config:${larkAppId}] text field ${spec.key} saved via card`);
      const textNote = await agentManagedNoteSuffix(larkAppId, spec.key, loc);
      return { toast: { type: textNote ? 'info' : 'success', content: `✓ ${spec.key} = ${r.newText}${textNote}` } };
    }

    // 消息额度使用独立私信子卡自由输入，与 Dashboard 的 1–1000 语义一致。
    if (value.action === 'config_quota_open') {
      const d = getConfigCardData(larkAppId, modelChoices);
      if (!d) return { toast: { type: 'error', content: t('cmd.config.no_bot', undefined, loc) } };
      try {
        await sendUserMessage(larkAppId, operatorOpenId!, buildConfigQuotaCard(d, loc), 'interactive');
        return { toast: { type: 'success', content: t('card.config.quota_sent', undefined, loc) } };
      } catch {
        return { toast: { type: 'error', content: t('card.config.quota_send_fail', undefined, loc) } };
      }
    }
    if (value.action === 'config_quota_save') {
      const fv: Record<string, string> = (action as any)?.form_value ?? {};
      const raw = String(fv.messageQuota ?? '').trim();
      let limit: number | null = null;
      if (raw) {
        const n = Number(raw);
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > MAX_GRANT_QUOTA) {
          return { toast: { type: 'error', content: t('card.config.quota_invalid', undefined, loc) } };
        }
        limit = n;
      }
      const qr = await updateBotGrantPrefs(larkAppId, { messageQuotaDefaultLimit: limit });
      if (!qr.ok) return { toast: { type: 'error', content: t('cmd.config.write_failed', { reason: qr.reason }, loc) } };
      return {
        toast: {
          type: 'success',
          content: limit == null
            ? t('card.config.quota_saved_default', undefined, loc)
            : t('card.config.quota_saved', { quota: limit }, loc),
        },
      };
    }

    // 兼容已发出的旧版下拉卡：'off' = 恢复内置策略，正整数 = 设定。
    if (value.action === 'config_quota') {
      const raw = (action as any)?.option ?? '';
      // legacy 是只读初始项，用来让历史 >1000 额度仍能生成合法下拉卡。
      if (raw === 'legacy') {
        return { toast: { type: 'info', content: t('card.config.quota_legacy_unchanged', undefined, loc) }, ...(await reRender()) };
      }
      let limit: number | null = null;
      if (raw !== 'off') {
        const n = Number(raw);
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > MAX_GRANT_QUOTA) {
          return { toast: { type: 'error', content: t('card.config.quota_invalid', undefined, loc) } };
        }
        limit = n;
      }
      const qr = await updateBotGrantPrefs(larkAppId, { messageQuotaDefaultLimit: limit });
      if (!qr.ok) return { toast: { type: 'error', content: t('cmd.config.write_failed', { reason: qr.reason }, loc) } };
      return { toast: { type: 'success', content: `✓ quota = ${limit ?? 'off'}` }, ...(await reRender()) };
    }

    const field = defaultPicker ? (effortPicker ? 'reasoningEffort' : 'model') : value.field as string | undefined;
    const spec = field ? findConfigField(field) : undefined;
    if (!spec || spec.kind === 'allowedUsers') {
      return { toast: { type: 'error', content: t('cmd.config.unknown_field', { field: field ?? '?', fields: '' }, loc) } };
    }

    const commitValue = (fieldValue: unknown) => defaultPicker
      ? applyConfigField(larkAppId, spec, fieldValue, {
          selectionKey: String(value.selection_key),
          requireLaunchModelSupport: true,
          actorOpenId: operatorOpenId,
          cliConfigDir: String((value as any).cli_config_dir ?? ''),
          ...(strictPickerModels ? { strictPickerModels } : {}),
          ...(strictConfigIdentity ? { strictConfigIdentity } : {}),
          ...(effortPicker
            ? { model: typeof value.expected_model === 'string' && value.expected_model ? value.expected_model : null }
            : { requirePickerModelChoice: true }),
        })
      : applyConfigField(larkAppId, spec, fieldValue, spec.configKey === 'model' ? {
          selectionKey: defaultModelSelectionKey(larkAppId),
          requirePickerModelChoice: true,
          actorOpenId: operatorOpenId,
        } : undefined);
    let r;
    if (value.action === 'config_toggle') {
      if (spec.kind !== 'boolean') return { toast: { type: 'error', content: t('cmd.config.invalid_bool', { field: spec.key, value: '' }, loc) } };
      const cur = configBooleanOn(spec, (cbot.config as any)[spec.configKey], cbot.config);
      r = await applyConfigField(larkAppId, spec, !cur);
    } else {
      const raw = (action as any)?.option ?? (action as any)?.input_value ?? '';
      if (defaultPicker && raw !== CONFIG_UNSET && (effortPicker ? !isCodexReasoningEffort(raw) : !DEFAULT_MODEL_VALUE_PATTERN.test(raw))) {
        return { toast: { type: 'error', content: t(effortPicker ? 'card.models.effort_invalid' : 'card.reply_actions.model_unsupported', undefined, loc) } };
      }
      // R13/R16/R17：Claude settings replaceBuiltInOptions 的严格目录只取自
      // 当前 settings 快照（声明 options 即探测器 replace 短路的权威列表），
      // 不请求完整 live 目录、不做网络探测，ACK 关键路径只有一次本地小文件读。
      // 账户边界与探测链路同源：复用共享 probe 上下文——canProbe=false
      // （readIsolation/oncall/凭据源重定向，数据根移到探针无法重建的 BOT_HOME）
      // 时不读源 profile；显式 ANTHROPIC_BASE_URL（网关/overlay）时 helper
      // 内部禁用 picker。仅对原生 claude-code 的具体模型选择生效；__unset__
      // 清除、非 Claude、effort 动作跳过。名单外旧卡值落盘前拒绝；名单与
      // 代际身份传入写锁，锁内重读身份防 A→B 翻转。
      if (defaultPicker && !effortPicker && raw !== CONFIG_UNSET
        && cbot.config.cliId === 'claude-code' && !cbot.config.wrapperCli
        // R18：Bot 级 customModelsOnly 是管理员显式开启的独占名单（卡片与
        // 写锁 custom-only 校验都以 Bot customModels 为准），优先级高于
        // Claude settings replace 目录；两套严格轴不互相否决。
        && cbot.config.customModelsOnly !== true) {
        let probe: ReturnType<typeof modelCatalogProbeContext> | undefined;
        try {
          probe = modelCatalogProbeContext(String(value.selection_key), cbot.config, process.env);
        } catch {
          probe = undefined;
        }
        if (probe?.canProbe) {
          const strict = readClaudeReplaceCatalogue({
            configDir: probe.configDir,
            env: probe.probeEnv,
            settingsEnv: probe.probeSettingsEnv,
          });
          if (strict) {
            strictPickerModels = strict.models;
            strictConfigIdentity = strict.identity;
            if (!strict.models.some(model => model === raw)) {
              return { toast: { type: 'warning', content: t('card.models.changed', undefined, loc) } };
            }
          }
        }
      }
      if (raw === CONFIG_UNSET) {
        if (!spec.clearable) return { toast: { type: 'error', content: t('cmd.config.not_clearable', { field: spec.key }, loc) }, ...(await reRender()) };
        r = await commitValue(null);
      } else {
        const coerced = coerceConfigValue(spec, raw);
        if (!coerced.ok) return { toast: { type: 'error', content: t('cmd.config.write_failed', { reason: coerced.reason }, loc) }, ...(await reRender()) };
        r = await commitValue(coerced.value);
      }
    }
    if (!r.ok) {
      if (r.reason === 'model_not_in_custom_picker') {
        return { toast: { type: 'warning', content: t('card.reply_actions.model_not_in_custom_picker', undefined, loc) }, ...(await reRender()) };
      }
      if (r.reason === 'config_selection_changed') {
        return { toast: { type: 'warning', content: t('card.models.changed', undefined, loc) }, ...(defaultPicker ? {} : await reRender()) };
      }
      if (defaultPicker && r.reason === 'reasoning_effort_not_supported_by_model') {
        return { toast: { type: 'warning', content: t(effortPicker ? 'card.models.effort_invalid' : 'card.models.effort_incompatible', undefined, loc) }, ...(await reRender()) };
      }
      const failure = configWriteFailureText(spec, r.reason, loc);
      return { toast: { type: failure.actionable ? 'warning' : 'error', content: failure.text } };
    }
    if (defaultPicker) {
      const pickerNote = await agentManagedNoteSuffix(larkAppId, spec.key, loc);
      // 以卡片携带的 selection_key（卡片渲染/点击时的选择形态）为代际基准：
      // 点击链路中的任何 await（写前严格目录解析、落盘、写后目录重取）期间，
      // CLI/wrapper/launch 形态若被并发改动，都不得把新卡片盖到旧形态上。
      const cardSelectionKey = String(value.selection_key);
      const pickerData = await defaultModelPickerData(larkAppId);
      const current = getBot(larkAppId);
      // 内层配置预算耗尽（代际持续不稳定）：保存已成功，只回 toast、不补卡片。
      if (!pickerData) {
        return { toast: { type: pickerNote ? 'info' : 'success', content: `✓ ${spec.key} = ${r.newText}${pickerNote}` } };
      }
      const { models: choices, load, customModelsOnly, cliConfigDir: dataCliConfigDir, replaceBuiltIn, modelLabels } = pickerData;
      if (defaultModelSelectionKey(larkAppId) !== cardSelectionKey || !botAcceptsLaunchModel(current.config)
        || !current.resolvedAllowedUsers.includes(operatorOpenId)
        || dataCliConfigDir !== (current.config.cliConfigDir ?? '')) {
        return { toast: { type: pickerNote ? 'info' : 'success', content: `✓ ${spec.key} = ${r.newText} · ${t('card.models.changed', undefined, loc)}${pickerNote}` } };
      }
      return { toast: { type: pickerNote ? 'info' : 'success', content: `✓ ${spec.key} = ${r.newText}${pickerNote}` },
        card: { type: 'raw' as const, data: JSON.parse(buildDefaultModelPickerCard(larkAppId, choices, current.config.model, loc,
          cardSelectionKey, { cliId: current.config.cliId, effort: current.config.reasoningEffort }, load, customModelsOnly,
          current.config.cliConfigDir ?? '', replaceBuiltIn, modelLabels)) } };
    }
    const fieldNote = await agentManagedNoteSuffix(larkAppId, spec.key, loc);
    return { toast: { type: fieldNote ? 'info' : 'success', content: `✓ ${spec.key} = ${r.newText}${fieldNote}` }, ...(await reRender()) };
  }

  // ─── /relay picker: confirm transfer (stage 2 → done) ──────────────────
  // The confirm button on the picker card fires this. Same logic as the
  // original (pre-two-stage) relay_pickup action: owner-check, pre-flight
  // conflict check, send M1, transferSession, delete picker card.
  if (value?.action === 'relay_confirm' && larkAppId) {
    const loc = localeForBot(larkAppId);
    const sourceSessionId = value.session_id;
    const targetChatId = value.target_chat_id;
    const targetRootId = value.root_id;
    // root_id IS the target anchor for thread-scope (the 话题 root); for chat-
    // scope the anchor is chatId and root_id is unused for routing.
    // target_chat_type tells transferSession whether the destination is a DM
    // (p2p) so the session's chatType flips with it; legacy cards lack the
    // field and default to 'group' (their pickers never offered DM targets).
    const targetScope = (value.target_scope as 'thread' | 'chat') ?? 'chat';
    const targetChatType = (value.target_chat_type as 'group' | 'p2p') ?? 'group';
    const cardVisibility = (value.visibility as 'private' | 'public') ?? 'public';
    const targetAnchor = targetScope === 'chat' ? targetChatId : targetRootId;
    const invokerOpenId = value.invoker_open_id as string | undefined;
    if (!sourceSessionId || !targetChatId || !targetRootId) {
      return { toast: { type: 'error', content: t('card.relay.toast_failed', { error: 'missing_value' }, loc) } };
    }
    // Invoker-only confirm: redundant with the ownerOpenId check below in
    // normal flow (invoker = session owner = picker invoker), but defends
    // against the edge case where the source session changed owners after
    // the picker was rendered, OR where the picker was shared/forwarded.
    // Legacy cards (no invoker_open_id) fall through to ownerOpenId only.
    if (invokerOpenId && operatorOpenId && invokerOpenId !== operatorOpenId) {
      return { toast: { type: 'error', content: t('card.relay.toast_not_invoker', undefined, loc) } };
    }
    // Locate the source session in the in-process registry. Since picker only
    // lists sessions of THIS bot in OTHER chats, the source must live in our
    // activeSessions — if it's gone, treat as not found rather than reaching
    // across daemons (cross-daemon pull is out of v1 scope).
    let sourceDs: DaemonSession | undefined;
    for (const cand of activeSessions.values()) {
      if (cand.larkAppId === larkAppId && cand.session.sessionId === sourceSessionId) {
        sourceDs = cand;
        break;
      }
    }
    if (!sourceDs) {
      return { toast: { type: 'error', content: t('card.relay.toast_not_found', undefined, loc) } };
    }
    if (sourceDs.session.ownerOpenId && sourceDs.session.ownerOpenId !== operatorOpenId) {
      return { toast: { type: 'error', content: t('card.relay.toast_not_owner', undefined, loc) } };
    }
    // Anchor-based self-relay guard: a thread-scope source in the SAME chat
    // (different 话题) is a legitimate cross-topic move, so refuse only when the
    // source and target anchors are identical.
    if (sessionAnchorId(sourceDs) === targetAnchor) {
      return { toast: { type: 'error', content: t('card.relay.toast_same_chat', undefined, loc) } };
    }
    // Real-session preflight — done BEFORE M1 send so a refusal doesn't
    // leave a misleading "已接力" announcement in the target chat.
    // collectRelayPickerEntries already filters scratches at render time,
    // but a stale picker (rendered before a scratch was created) could
    // still produce a confirm click; this is the depth defense.
    const { isDisposableCommandScratch, isRelayableRealSession } = await import('../../core/worker-pool.js');
    if (!isRelayableRealSession(sourceDs)) {
      return { toast: { type: 'error', content: t('card.relay.toast_not_started_yet', undefined, loc) } };
    }
    // Pre-flight target-chat conflict check — done BEFORE sendMessage M1 so
    // a refusal doesn't leave a misleading "已接力" announcement in the
    // target chat (王皓 caught this in testing). Mirror the same predicate
    // transferSession uses. Only a narrowly classified daemon-command scratch
    // may be ignored; worker-less queued/adopt/deferred/real sessions still own
    // the anchor and must block before a misleading M1 is sent.
    const targetConflict = [...activeSessions.values()].find(c =>
      c !== sourceDs
      && c.larkAppId === larkAppId
      && sessionAnchorId(c) === targetAnchor
      && !isDisposableCommandScratch(c)
    );
    if (targetConflict) {
      const conflictTitle = targetConflict.session.title || targetConflict.session.sessionId.substring(0, 8);
      // Send as a regular text message in the target chat instead of a
      // popup toast — per王皓's preference for visible/persistent error
      // ("不要用弹窗，就用消息形式"). No toast returned so the operator
      // sees the chat message land where the error actually applies.
      // Pass raw text — sendMessage wraps text-msgType bodies itself; the
      // earlier `JSON.stringify({text: ...})` caused double-wrapping and
      // Lark rendered the JSON literally (王皓 caught this in the M1).
      const errText = t('cmd.relay.target_has_session_msg', { title: conflictTitle }, loc);
      sendMessage(larkAppId, targetChatId, errText, 'text').catch(() => undefined);
      return;
    }
    // Resolve a friendly source chat label for the M1 announcement — falls
    // back to the raw chatId if Lark can't return a name. A p2p source has no
    // chat name (chat.get often fails or returns empty for DMs) — use the
    // locale-aware 单聊 label instead of leaking a raw oc_ id into the M1.
    const { getChatName } = await import('./client.js');
    const sourceLabel = sourceDs.chatType === 'p2p'
      ? t('card.relay.type_p2p', undefined, loc)
      : (await getChatName(larkAppId, sourceDs.chatId)) ?? sourceDs.chatId;
    // Send the M1 announcement.
    //   chat-scope: a plain top-level message; its id becomes the (audit-only)
    //               rootMessageId after the transfer (mirrors /relay --create).
    //   thread-scope: reply_in_thread INTO the target 话题 (anchor) so the
    //               announcement lands in the 话题; the session anchors on the
    //               话题 root (targetAnchor), NOT the M1 id.
    let m1MessageId: string;
    try {
      const m1Text = t(targetChatType === 'p2p' ? 'cmd.relay.m1_announce_dm' : 'cmd.relay.m1_announce', { sourceChat: sourceLabel, groupName: targetChatId }, loc);
      m1MessageId = targetScope === 'thread'
        ? await replyMessage(larkAppId, targetAnchor, m1Text, 'text', /*replyInThread*/ true)
        : await sendMessage(larkAppId, targetChatId, m1Text, 'text');
    } catch (err: any) {
      return { toast: { type: 'error', content: t('card.relay.toast_failed', { error: err?.message ?? 'send_m1_failed' }, loc) } };
    }
    const { transferSession, TRANSFER_DETACH_FENCE_PICKER_MS } = await import('../../core/worker-pool.js');
    // chat-scope → anchor on the M1 id (audit-only); thread-scope → anchor on
    // the 话题 root (targetAnchor) so future replies in the 话题 route here.
    // In-process picker relay has no HTTP abort above it (unlike the cross-daemon
    // /relay --create peer path), so give the observer-detach fence generous
    // headroom — a clean-but-slightly-slow worker teardown (~3.5s observed) must
    // not be misclassified as worker_detach_timeout.
    const r = targetScope === 'thread'
      ? await transferSession(sourceDs.session.sessionId, targetChatId, targetAnchor, targetChatType, 'thread', { detachTimeoutMs: TRANSFER_DETACH_FENCE_PICKER_MS })
      : await transferSession(sourceDs.session.sessionId, targetChatId, m1MessageId, targetChatType, 'chat', { detachTimeoutMs: TRANSFER_DETACH_FENCE_PICKER_MS });
    if (!r.ok) {
      // Best-effort: orphan M1 cleanup so a failed transfer doesn't leave a
      // misleading "已接力" message in the target chat (王皓's "明明失败了
      // 却返回成功了" complaint). Race-condition fallback only — the
      // pre-flight checks above should catch the common cases first.
      deleteMessage(larkAppId, m1MessageId).catch(() => { /* leave it */ });
      // Deliver the failure as a VISIBLE message, never a toast. The confirm
      // handler awaits the detach fence (up to TRANSFER_DETACH_FENCE_PICKER_MS
      // = 8s), which always exceeds the 2.5s card-ACK window — once the generic
      // "后台处理中" ACK has gone out, a toast can no longer be surfaced and is
      // silently dropped (only a `not shown to user` log line remained; this is
      // exactly the failure 申晗 hit — a false-timeout relay whose error the
      // user never saw). transferSession never commits the routing rewrite on
      // ANY !ok path, so the source session is always still intact; the copy
      // reassures the user it was not lost and points at a concrete retry (the
      // picker card + its 确认 button survive — we only delete them on success
      // below). Land the notice where the user is looking, mirroring the M1
      // delivery target: thread-scope → reply_in_thread into the 话题;
      // chat-scope → a top-level message in the target chat.
      const failText =
        r.error === 'worker_detach_timeout' ? t('card.relay.fail_timeout', undefined, loc)
        : r.error === 'worker_busy' ? t('card.relay.fail_worker_busy', undefined, loc)
        : r.error === 'target_chat_has_session' ? t('cmd.relay.target_has_session_msg', { title: '' }, loc)
        : r.error === 'adopt_not_relayable' ? t('card.relay.toast_adopt_not_relayable', undefined, loc)
        : r.error === 'not_started_yet' ? t('card.relay.toast_not_started_yet', undefined, loc)
        : t('card.relay.fail_generic', { error: r.error }, loc);
      try {
        if (targetScope === 'thread') {
          await replyMessage(larkAppId, targetAnchor, failText, 'text', /*replyInThread*/ true);
        } else {
          await sendMessage(larkAppId, targetChatId, failText, 'text');
        }
      } catch (e) {
        logger.warn(`[card-action] relay failure notice send failed (${e instanceof Error ? e.message : e}); relay error was: ${r.error}`);
      }
      return;
    }
    // Best-effort: remove the picker card now that the selection resolved.
    // Ephemeral (private) pickers need the ephemeral-delete endpoint —
    // deleteMessage (im/v1/messages) doesn't apply to ephemeral message ids.
    if (cardMessageId && larkAppId) {
      if (cardVisibility === 'private') {
        const { deleteEphemeralCard } = await import('./client.js');
        deleteEphemeralCard(larkAppId, cardMessageId).catch(() => { /* leave it */ });
      } else {
        deleteMessage(larkAppId, cardMessageId).catch(() => { /* leave it */ });
      }
    }
    return { toast: { type: 'success', content: t('card.relay.toast_success', undefined, loc) } };
  }

  // v3 humanGate 审批卡（独立 namespace，不混 v0.2 wait path）。**在通用 sensitive
  // 权限门之前**处理（codex medium）：v3 卡 value 没有 root_id/session_id，通用门只能
  // 用 chatId=undefined 做粗判，可能误拦；v3 自己的 `canResolve(binding, operator)`
  // 才有 run binding 的 chatId，是权威权限门。
  // 六类 v3 卡片按固定顺序试谓词（见 card-action-routes.ts 的 V3_CARD_ROUTES）；
  // 命中后对应 deps 未接线则静默 return（与原行为一致）。
  const v3Route = findV3CardRoute(value?.action);
  if (v3Route) {
    return await v3Route.run({ value, operatorOpenId, larkAppId, cardMessageId, formValue: action?.form_value, deps });
  }

  // 过 canOperate 门的动作清单与三处例外（拒绝 toast / pendingRepo 发起人放行 /
  // 话题会话发起人关闭自己的会话）登记在 card-action-routes.ts 的 SENSITIVE_CARD_ACTIONS；
  // 漏登记 = 任何人都能点。
  const sensitiveMeta = sensitiveCardActionMeta(value?.action);
  if (sensitiveMeta) {
    const rootId = value?.root_id;
    // activeSessions is keyed by sessionKey(anchor, larkAppId) — `${anchor}::${larkAppId}`
    // (double colon). Earlier this was hand-spliced with a single colon and
    // always missed, falling through to the bare-rootId legacy lookup; that
    // worked for permission gating only because chatId came from elsewhere
    // most of the time. Use sessionKey() so the bot-scoped lookup actually
    // hits, and keep the bare-rootId fallback for legacy single-bot cards.
    const ds = rootId
      ? (larkAppId
          ? getSessionByActionValue(activeSessions, rootId, larkAppId, value?.session_id, value?.action)
          : activeSessions.get(rootId))
      : undefined;
    // Resume / worktree cleanup target a closed session — fall back to the
    // persistent store so we can still pin chatId/larkAppId for the canOperate gate.
    const closedForCtx = !ds
      && (value?.action === 'resume' || value?.action === CLEANUP_SESSION_WORKTREE_ACTION)
      && value?.session_id
      ? sessionStore.getSession(value.session_id)
      : undefined;
    const effectiveAppId = larkAppId ?? ds?.larkAppId ?? closedForCtx?.larkAppId;
    const chatId = ds?.chatId ?? closedForCtx?.chatId;
    // pendingRepo 阶段，会话发起人（含 chat-granted 用户）可以 skip_repo / 手动填目录
    // 起会话——与 repo 下拉选择同款例外，否则被授权人连自己的首次会话都启动不了。
    // 注意：worktree_toggle_mode 故意不在此列——它持久写 bot 级 worktreeMultiPicker
    // （影响该 bot 所有后续会话），属管理动作，必须走 canOperate，不能让 talk-only/
    // chat-granted 用户借「开自己的 pending 卡」绕过去改 bot 配置。
    const pendingRepoOwnerException =
      sensitiveMeta.pendingRepoOwnerException === true && !!ds?.pendingRepo &&
      !!operatorOpenId && operatorOpenId === ds.session.ownerOpenId;
    // 按话题划分的会话（含私聊）的发起人（含 chat-granted 用户）可以关闭自己发起的会话。
    // 开启 sessionOwnerReminder 后，botmux 会定期 @ 发起人跟进，却没给 ta 收尾的入口，点
    // 「关闭会话」被这道门静默丢弃，最后只能找管理员代关。open_id 是 app-scoped：ds 按收到
    // 回调的 larkAppId 解析，两侧是同一个 bot 视角下的身份，不能拿别的应用下的 open_id 来比。
    const sessionOwnerException = sensitiveMeta.sessionOwnerException === true
      && !!ds && !!operatorOpenId
      && operatorOpenId === ds.session.ownerOpenId
      && (ds.scope ?? ds.session.scope) === 'thread'
      && !isSharedAdoptSession(ds);
    if (effectiveAppId) {
      if (sessionOwnerException && !canOperate(effectiveAppId, chatId, operatorOpenId)) {
        logger.info(`Card action "${value?.action}" allowed for session owner without operate permission: ${operatorOpenId} (chat=${chatId})`);
      }
      if (!pendingRepoOwnerException && !sessionOwnerException && !authorizedPersonalOwnerDmAction && !canOperate(effectiveAppId, chatId, operatorOpenId)) {
        logger.info(`Card action "${value?.action}" blocked for non-operator user: ${operatorOpenId} (chat=${chatId})`);
        // get_write_link 显式破例：其余敏感动作沿用「静默 block（仅日志）」的既有设计
        // （test/card-handler-repo-select.test.ts 把这点 pin 住了），但「获取操作链接」是
        // 用户主动点的取权动作，静默会让人以为按钮坏了——给一条明确的「无操作权限」toast。
        if (sensitiveMeta.denyToastKey) {
          return { toast: { type: 'warning', content: t(sensitiveMeta.denyToastKey, undefined, localeForBot(effectiveAppId)) } };
        }
        return;
      }
    } else {
      const bots = getAllBots();
      const allowedUsers = bots.flatMap(b => b.resolvedAllowedUsers);
      // globalGrants 与 allowedChatGroups 同理计入 hasAllowlist：只配 globalGrants（talk-only）
      // 也算限制态，否则这条手写 fallback 会算成 false → 敏感动作 fall through 成全开放。
      // 注意只进 hasAllowlist 判定，命中仍只认 allowedUsers（与 canOperate 一致，不授 operate）。
      const hasAllowlist = allowedUsers.length > 0
        || bots.some(b => (b.config.allowedChatGroups?.length ?? 0) > 0)
        || bots.some(b => (b.config.globalGrants?.length ?? 0) > 0)
        // p2pOpen 与群聊自由对话配置同理（与 evaluateTalk 的 botHasConfiguredAllowlist
        // 保持一致）：它们都是显式的权限边界声明，不能让这条 fallback 把只配自由对话的
        // 部署算成无白名单 → 敏感卡片动作 fall through 成全开放。
        || bots.some(b => b.config.p2pOpen === true)
        || bots.some(b => hasConfiguredGroupFreeTalk(b.config));
      if (hasAllowlist && (!operatorOpenId || !allowedUsers.includes(operatorOpenId))) {
        logger.info(`Card action "${value?.action}" blocked for non-allowed user: ${operatorOpenId}`);
        // 与上面 non-operator 分支同理：仅 get_write_link 破例给 toast，其余保持静默。
        if (sensitiveMeta.denyToastKey) {
          return { toast: { type: 'warning', content: t(sensitiveMeta.denyToastKey, undefined, localeForBot(larkAppId)) } };
        }
        return;
      }
    }
  }

  // Historical v2 workflow cards remain in chat history after the runtime is
  // removed. Treat every legacy callback as a tombstone instead of allowing it
  // to fall through to an unrelated generic card action.
  if (
    typeof value?.action === 'string' &&
    (value.action.startsWith('wf_') || value.action.startsWith('dash_workflows_'))
  ) {
    return {
      toast: {
        type: 'warning',
        content: 'v2 workflow 已下线；旧卡片不再可操作，请迁移定义后使用 /workflow。',
      },
    };
  }

  // Session-closed card「清理 worktree」(#698): the card carries only the session
  // id; ownership, idleness and cleanliness are re-proven from the store and
  // git after the ACK, and the result is patched into the same card.
  if (value?.action === CLEANUP_SESSION_WORKTREE_ACTION) {
    const loc = localeForBot(larkAppId);
    return handleSessionWorktreeCleanupAction(
      { larkAppId, operatorOpenId, sessionId: value.session_id, cardMessageId },
      {
        canOperate,
        getSession: sessionId => sessionStore.getSession(sessionId),
        buildCard: (session, state) => state.phase === 'running'
          // ACK the progress card immediately. A model-less TTADK resume command
          // is hidden until the deferred build can prove its capability; never
          // substitute the legacy -m fallback merely to meet the ACK window.
          ? buildClosedSessionCard(session, loc, state, { suppressUnprobedTtadkResume: true })
          : buildClosedSessionCardAsync(session, loc, state),
        cleanup: (sessionId, appId) => cleanupSessionWorktree(sessionId, appId),
        updateCard: (messageId, card) => updateMessage(larkAppId!, messageId, card),
        sendToOperator: (openId, card) => sendUserMessage(larkAppId!, openId, card, 'interactive'),
        log: message => logger.warn(message),
        locale: loc,
      },
    );
  }

  // Handle session card button actions (restart/close)
  // ─── /adopt V2 picker: state-changing re-renders (pick / page / search) ─
  // Mirrors the /relay picker. Lark cards are stateless server-side, so every
  // callback value carries the full state (search / page / selected / root_id /
  // invoker). We reuse the candidates snapshot cached at first render so a page
  // flip or search doesn't re-shell-out to tmux; on a cache miss (TTL expiry /
  // daemon restart) we re-discover and re-cache.
  if (value?.action && larkAppId && ['adopt_pick', 'adopt_page', 'adopt_search'].includes(value.action as string)) {
    const callbackStartedAt = Date.now();
    const rootId = value.root_id as string | undefined;
    if (!rootId) return { toast: { type: 'error', content: t('card.adopt.toast_missing_value', undefined, localeForBot(larkAppId)) } };
    const loc = localeForBot(larkAppId);
    const ds = getSessionByCardSourceIdentity(
      activeSessions,
      rootId,
      larkAppId,
      value.source_session_id as string | undefined,
      value.action as string,
    );
    if (!ds) return { toast: { type: 'error', content: t('card.adopt.toast_no_session', undefined, loc) } };

    // Owner-only, same gate as the command path.
    if (!canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) {
      return { toast: { type: 'error', content: t('card.adopt.toast_no_perm', undefined, loc) } };
    }
    // Pin the card to its summoner (legacy cards without the field pass through).
    const invokerOpenId = value.invoker_open_id as string | undefined;
    if (invokerOpenId && operatorOpenId && invokerOpenId !== operatorOpenId) {
      return { toast: { type: 'error', content: t('card.adopt.toast_not_invoker', undefined, loc) } };
    }

    // Reconstruct next state from the action.
    let nextSearch = (value.search as string) ?? '';
    let nextPage = Number(value.page ?? 0) || 0;
    let nextSelected: string | undefined = (value.selected as string) || undefined;
    if (value.action === 'adopt_search') {
      nextSearch = String((action as any)?.input_value ?? '').trim();
      nextPage = 0;
      nextSelected = undefined; // new filter → drop selection
    } else if (value.action === 'adopt_page') {
      nextPage = Number(value.page ?? 0) || 0;
    } else if (value.action === 'adopt_pick') {
      nextSelected = value.entry_key as string | undefined;
    }

    const botCfg = getBot(ds.larkAppId).config;
    const {
      collectAdoptCandidates,
      adoptPickerCacheKey,
      cacheAdoptCandidates,
      getCachedAdoptCandidates,
      ADOPT_CALLBACK_COLLECT_BUDGET_MS,
    } = await import('../../services/adopt-picker.js');
    const adoptBotEnv = resolveAdoptDiscoveryEnv(process.env, botCfg, ds.session);
    const historySource = codexAdoptHistorySource(botCfg, ds);
    // Keep the launch-home cache identity when unset; an explicit history source
    // (including an invalid one) must not reuse the launch-home snapshot.
    const pickerEnv = botCfg.cliId === 'codex' && historySource !== null
      ? { ...adoptBotEnv, CODEX_HOME: historySource ?? '' }
      : adoptBotEnv;
    const pickerKey = adoptPickerCacheKey(rootId, botCfg.cliId, ds, pickerEnv);
    let candidates = getCachedAdoptCandidates(pickerKey, Date.now());
    if (!candidates || candidates.codexAdoptHistoryDir !== historySource) {
      const { adoptHistoryDiscovery, ADOPT_RESUME_LIMIT } = await import('../../core/command-handler.js');
      candidates = await collectAdoptCandidates(
        botCfg.cliId, botCfg.cliPathOverride, activeSessions,
        adoptHistoryDiscovery(botCfg.cliId, historySource), ADOPT_RESUME_LIMIT,
        botCfg.cliRuntime?.executable,
        // Re-collecting inside the callback: keep live-name lookups within
        // Lark's 3 s budget.
        {
          deadlineMs: callbackStartedAt + ADOPT_CALLBACK_COLLECT_BUDGET_MS,
          ...(adoptBotEnv ? { botEnv: adoptBotEnv } : {}),
        },
      );
      if (historySource !== codexAdoptHistorySource(getBot(ds.larkAppId).config, ds)) {
        return { toast: { type: 'warning', content: t('cmd.adopt.codex_history_changed', undefined, loc) } };
      }
      candidates.codexAdoptHistoryDir = historySource;
      cacheAdoptCandidates(pickerKey, candidates, Date.now());
    } else if (value.action === 'adopt_pick') {
      // A pick usually precedes confirm, and the resume confirm reads this
      // snapshot: renew it so a pick just before the TTL still reaches confirm.
      cacheAdoptCandidates(pickerKey, candidates, Date.now());
    }
    const { buildAdoptSelectCard } = await import('./card-builder.js');
    const cardJson = buildAdoptSelectCard(
      candidates.sessions, rootId, loc, candidates.resumable,
      { selectedKey: nextSelected, searchQuery: nextSearch, page: nextPage },
      invokerOpenId ?? operatorOpenId,
      candidates.resumeLimit,
      botCfg.cliId,
      sessionRuntimeDisplayName(ds),
      ds.session.sessionId,
    );
    // event-dispatcher wraps this as { card: { type: 'raw', data } } → in-place patch.
    return JSON.parse(cardJson);
  }

  // ─── /adopt V2 picker: confirm (dispatch to adopt or resume-import) ─────
  // Confirm does NOT trust the cached snapshot for liveness — a live pane may
  // have exited since render. Live targets re-discover (fast-path by tmux
  // target to stay inside Lark's 3s callback budget); resume targets re-scan
  // disk. The cached entry only tells us WHICH target the key refers to.
  if (value?.action === 'adopt_confirm' && larkAppId) {
    const rootId = value.root_id as string | undefined;
    const entryKey = value.entry_key as string | undefined;
    if (!rootId || !entryKey) return;
    const loc = localeForBot(larkAppId);
    const ds = getSessionByCardSourceIdentity(
      activeSessions,
      rootId,
      larkAppId,
      value.source_session_id as string | undefined,
      value.action as string,
    );
    const sKey = ds ? activeSessionKey(ds) : sessionKey(rootId, larkAppId);
    if (!ds) return { toast: { type: 'error', content: t('card.adopt.toast_no_session', undefined, loc) } };
    // The picker can live in a folded chat-scope topic while rootId remains the
    // chat session anchor. Freeze the trusted card placement before adoption
    // mutates the session, so its success/error replies stay beside the picker.
    const replyOptionsPromise = cardReplyOptions(larkAppId, cardMessageId, ds.chatId);
    const pickerSessionReply: CardHandlerDeps['sessionReply'] = async (
      rid,
      content,
      msgType,
      appId,
      turnId,
      opts,
    ) => {
      const placement = await replyOptionsPromise;
      return routeSessionReply(
        rid,
        content,
        msgType,
        appId,
        turnId,
        opts?.replyTarget || !placement
          ? opts
          : { ...opts, replyTarget: placement.replyTarget },
      );
    };
    const pickerDeps: CardHandlerDeps = { ...deps, sessionReply: pickerSessionReply };
    const pickerReply = (content: string, msgType?: string) =>
      pickerSessionReply(rootId, content, msgType, larkAppId);
    const sourceSession = ds.session;
    if (isSessionTransferring(ds)) {
      return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)) } };
    }
    if (!canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) {
      return { toast: { type: 'error', content: t('card.adopt.toast_no_perm', undefined, loc) } };
    }
    const invokerOpenId = value.invoker_open_id as string | undefined;
    if (invokerOpenId && operatorOpenId && invokerOpenId !== operatorOpenId) {
      return { toast: { type: 'error', content: t('card.adopt.toast_not_invoker', undefined, loc) } };
    }

    const botCfg = getBot(ds.larkAppId).config;
    const { clearAdoptCandidates, getCachedAdoptCandidates, collectLiveSessionIds, collectLiveExclusionSet, collectLiveAdoptableSessions, adoptPickerCacheKey } = await import('../../services/adopt-picker.js');

    const adoptBotEnv = resolveAdoptDiscoveryEnv(process.env, botCfg, ds.session);
    const historySource = codexAdoptHistorySource(botCfg, ds);
    const pickerEnv = botCfg.cliId === 'codex' && historySource !== null
      ? { ...adoptBotEnv, CODEX_HOME: historySource ?? '' }
      : adoptBotEnv;
    const pickerKey = adoptPickerCacheKey(rootId, botCfg.cliId, ds, pickerEnv);

    // ── Resume-import path (key = "resume:<cliSessionId>") ──────────────
    if (entryKey.startsWith('resume:')) {
      const cliSessionId = botCfg.cliId === 'codex'
        ? adoptResumeId(entryKey, historySource)
        : entryKey.slice('resume:'.length);
      const { adoptHistoryDiscovery, startResumeImportSession, ADOPT_RESUME_LIMIT } = await import('../../core/command-handler.js');
      const discoverResumableSessionsForBot = adoptHistoryDiscovery(botCfg.cliId, historySource);
      // Re-query with the same live-session exclusion the card was rendered
      // with, or entries that filled the cap in place of live duplicates would
      // be cut off. While a fresh snapshot exists its ids are authoritative and
      // panes are not re-scanned (3s callback budget). A missing/expired
      // snapshot (cache TTL, daemon restart, an old card whose target left the
      // 20-entry list) loses those ids; for ID-targeted lookup re-enumerate
      // live panes once so a same-id running session is excluded instead of
      // resume-imported into a second CLI on the same rollout.
      const exactSupported = supportsExactAdoptId(botCfg.cliId);
      const snapshot = getCachedAdoptCandidates(pickerKey, Date.now());
      let liveSessionIds = snapshot
        ? (snapshot.liveSessionIds ?? collectLiveSessionIds(snapshot.sessions))
        : undefined;
      // The flag is cached with the snapshot: a fresh card rendered while a
      // Codex fd table was unreadable must not fail open on confirm.
      let liveEnumerationFailed = snapshot?.liveEnumerationFailed === true;
      if (exactSupported && !snapshot && cliSessionId !== undefined) {
        const liveSessions = await collectLiveAdoptableSessions(
          botCfg.cliId, botCfg.cliRuntime?.executable, activeSessions,
        );
        const exclusion = collectLiveExclusionSet(liveSessions);
        liveSessionIds = exclusion.ids;
        liveEnumerationFailed = exclusion.codexEnumerationFailed;
      }
      if (
        ds.session !== sourceSession || ds.session.status !== 'active'
        || activeSessions.get(sKey) !== ds || isSessionTransferring(ds)
      ) {
        return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)) } };
      }
      if (liveEnumerationFailed) {
        // Cannot prove the target is not live (unreadable Codex fd table).
        // Keep the card for retry instead of resume-importing a duplicate.
        await pickerReply(t('cmd.adopt.live_check_unavailable', undefined, localeForBot(ds.larkAppId)));
        return;
      }
      const resumable = cliSessionId === undefined ? [] : await discoverResumableSessionsForBot(
        botCfg.cliId, botCfg.cliPathOverride, activeSessions, ADOPT_RESUME_LIMIT, liveSessionIds, adoptBotEnv,
        exactSupported ? cliSessionId : undefined,
      );
      const target = resumable.find(r => adoptResumeKey(r) === entryKey);
      if (!target) {
        await pickerReply(t('cmd.adopt.resume_not_found', undefined, localeForBot(ds.larkAppId)));
        clearAdoptCandidates(pickerKey);
        if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
        return;
      }
      await startResumeImportSession(target, ds, { ...pickerDeps, getActiveCount: () => 0 }, larkAppId);
      clearAdoptCandidates(pickerKey);
      if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
      return;
    }

    // ── Live-adopt path (key = "live:...") ──────────────────────────────
    // The cached snapshot only tells us WHICH pane the key referred to; we
    // re-discover fresh so startAdoptSession gets a live pid (a pane may have
    // exited since render). adoptLiveKey mirrors the builder's key format so
    // a freshly-discovered session maps back to the clicked entry_key.
    const { adoptLiveKey } = await import('./card-builder.js');
    const { discoverAdoptableSessions, discoverAdoptableSessionByTarget, excludeOwnedHerdrAdoptTargets } = await import('../../core/session-discovery.js');
    const { discoverAdoptableZellijSessions } = await import('../../core/zellij-adopt-discovery.js');
    async function resolveLive() {
      if (entryKey!.startsWith('live:orca:')) {
        const { discoverAdoptableOrcaSessionByHandle } = await import('../../core/orca-adopt-discovery.js');
        const handle = entryKey!.slice('live:orca:'.length);
        const target = await discoverAdoptableOrcaSessionByHandle(
          handle,
          botCfg.cliId,
          botCfg.cliRuntime?.executable,
        );
        return target && adoptLiveKey(target) === entryKey ? target : undefined;
      }
      // Zellij keys carry "live:zellij:" — resolve from the zellij backend.
      if (entryKey!.startsWith('live:zellij:')) {
        return discoverAdoptableZellijSessions(botCfg.cliId, botCfg.cliRuntime?.executable)
          .find(s => adoptLiveKey(s) === entryKey);
      }
      // Fast path: the key IS "live:<adoptTargetKey>" = "live:tmux:<target>:<pid>".
      // Parse the tmux target for a cheap single-pane resolve, staying under
      // Lark's 3s callback budget (a full scan can take seconds on many panes).
      const inner = entryKey!.slice('live:'.length); // e.g. "tmux:0:2.0:12345"
      const parts = inner.split(':');
      if (parts[0] === 'tmux' && parts.length >= 3) {
        const tmuxTarget = parts.slice(1, -1).join(':'); // drop "tmux" + trailing pid
        const fast = discoverAdoptableSessionByTarget(
          tmuxTarget,
          botCfg.cliId,
          botCfg.cliRuntime?.executable,
        );
        if (fast && adoptLiveKey(fast) === entryKey) return fast;
      }
      const ownedHerdrTargets = [...activeSessions.values()].flatMap(active => {
        const t2 = active.session.persistentBackendTarget;
        return active.session.status === 'active' && !active.adoptedFrom && t2?.backendType === 'herdr' && !!t2.agentName
          ? [{ sessionName: t2.sessionName, agentName: t2.agentName }] : [];
      });
      return excludeOwnedHerdrAdoptTargets(
        discoverAdoptableSessions(botCfg.cliId, botCfg.cliRuntime?.executable),
        ownedHerdrTargets,
      )
        .find(s => adoptLiveKey(s) === entryKey);
    }
    let target = await resolveLive();
    for (let attempt = 0; !target && attempt < 3; attempt++) {
      await new Promise(r => setTimeout(r, 150));
      target = await resolveLive();
    }
    if (
      ds.session !== sourceSession || ds.session.status !== 'active'
      || activeSessions.get(sKey) !== ds || isSessionTransferring(ds)
    ) {
      return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)) } };
    }
    if (!target) {
      await pickerReply(t('cmd.adopt.target_exited', undefined, localeForBot(ds.larkAppId)));
      clearAdoptCandidates(pickerKey);
      if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
      return;
    }
    const { startAdoptSession } = await import('../../core/command-handler.js');
    await startAdoptSession(target, ds, { ...pickerDeps, getActiveCount: () => 0 }, larkAppId);
    clearAdoptCandidates(pickerKey);
    if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
    return;
  }

  if (value?.action) {
    const { action: actionType, root_id: rootId } = value;
    const exactPicker = REPO_PICKER_VALUE_ACTIONS.has(actionType)
      ? exactRepoPickerSession(activeSessions, rootId, larkAppId, cardMessageId)
      : undefined;
    const ds = exactPicker === null
      ? undefined
      : exactPicker ?? (larkAppId
        ? getSessionByActionValue(activeSessions, rootId, larkAppId, value.session_id, actionType)
        : activeSessions.get(rootId));
    if (ds && !validatePrincipalLaneCardActionAuthority(ds, cardMessageId, activeSessions)) {
      logger.warn(
        `[${tag(ds)}] Rejected stale principal-lane card action=${actionType} `
        + `card=${cardMessageId?.substring(0, 12) ?? 'missing'}`,
      );
      return {
        toast: {
          type: 'warning',
          content: '该卡片已不属于当前任务，请使用最新卡片。',
        },
      };
    }

    if (actionType === TOPIC_START_ACTION) {
      if (!ds || !larkAppId || value.session_id !== ds.session.sessionId || rootId !== sessionAnchorId(ds)) return;
      return confirmTopicStart(
        { ds, rootId, cardMessageId, larkAppId, operatorOpenId, activeSessions, sessionReply },
        action?.form_value ?? {}, value.worktree === 'true', lastRepoScan.get(ds.chatId),
      );
    }
    if (ds?.pendingRepo && ds.session.pendingRepoSetup?.requiresConfirmation
      && ['skip_repo', 'repo_manual_submit', 'repo_rebuild_worktree', 'repo_worktree_submit', 'worktree_toggle_mode'].includes(actionType)) {
      return { toast: { type: 'warning', content: t('card.repo.toast_stale_picker', undefined, localeForBot(ds.larkAppId)) } };
    }

    const launchLocalCli = (target: DaemonSession, locDs: Locale) => {
      const cliId = sessionCliId(target);
      const mode = localCliOpenMode();
      const preflight = preflightLocalCliOpen(target, { cliId, mode });
      if (!preflight.ok) {
        logger.warn(`[${tag(target)}] Rejected ${actionType} preflight: ${preflight.error}: ${preflight.message}`);
        if (preflight.error === 'missing_resume_id') {
          return { toast: { type: 'warning', content: t('card.action.local_cli_not_ready', undefined, locDs) } };
        }
        if (preflight.error === 'unsupported_cli' || preflight.error === 'unsupported_backend' || preflight.error === 'missing_attach_target') {
          return { toast: { type: 'warning', content: t('card.action.local_terminal_unsupported', { cliName: sessionCliDisplayName(target) }, locDs) } };
        }
        return { toast: { type: 'error', content: t('card.action.local_cli_failed', { reason: preflight.message }, locDs) } };
      }
      const reportFailure = (reason: string) => {
        if (value.visibility === 'private') {
          logger.warn(`[${tag(target)}] ${actionType} failed for private card; suppressing public fallback: ${reason}`);
          return;
        }
        void sessionReply(rootId, t('card.action.local_cli_failed', { reason }, locDs))
          .catch((err) => logger.warn(`[${tag(target)}] ${actionType} failure reply failed: ${err instanceof Error ? err.message : String(err)}`));
      };
      void openLocalCliInIterm(target, { cliId, mode })
        .then((result) => {
          if (!result.ok) {
            logger.warn(`[${tag(target)}] ${actionType} failed: ${result.error}: ${result.message}`);
            reportFailure(result.message);
            return;
          }
          logger.info(`[${tag(target)}] ${actionType} launched local terminal for ${cliId} (${mode})`);
        })
        .catch((err) => {
          const reason = err instanceof Error ? err.message : String(err);
          logger.warn(`[${tag(target)}] ${actionType} crashed: ${reason}`);
          reportFailure(reason);
        });
      return {
        toast: {
          type: 'success',
          content: t('card.action.local_cli_opened', { cliName: sessionCliDisplayName(target) }, locDs),
        },
      };
    };

    const guardLocalCliOpen = (target: DaemonSession, locDs: Locale) => {
      if (!isLocalCliOpenConfigured()) {
        logger.info(`[${tag(target)}] Rejected ${actionType}: native CLI opening is disabled`);
        return { toast: { type: 'warning', content: t('card.action.local_cli_disabled', undefined, locDs) } };
      }
      if (!isLocalCliOpenCapable()) {
        logger.info(`[${tag(target)}] Rejected ${actionType}: daemon host cannot open the native CLI`);
        return {
          toast: {
            type: 'warning',
            content: t('card.action.local_terminal_unsupported', { cliName: sessionCliDisplayName(target) }, locDs),
          },
        };
      }
    };

    if (ds && actionType === 'open_local_cli') {
      const actualCliId = sessionCliId(ds);
      const locDs = localeForBot(ds.larkAppId);
      if (!value?.cli_id) {
        return { toast: { type: 'error', content: t('card.action.local_cli_missing_cli_id', undefined, locDs) } };
      }
      if (value.cli_id !== actualCliId) {
        logger.warn(
          `[${tag(ds)}] Rejected open_local_cli from mismatched CLI card: expected=${value.cli_id} actual=${actualCliId}`,
        );
        return { toast: { type: 'error', content: t('card.action.local_cli_cli_mismatch', undefined, locDs) } };
      }
    } else if (ds && !validateCardCliBinding(ds, value)) return;

    if (actionType === 'open_local_cli') {
      const locDs = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, locDs) } };
      }
      const blocked = guardLocalCliOpen(ds, locDs);
      if (blocked) return blocked;
      return launchLocalCli(ds, locDs);
    }

    // 🔊 语音总结 — no permission gate (任意人可点). Inject a condense-and-speak
    // instruction into the session; the model emits the voice via
    // `botmux send --voice`. Dedup per card so only one voice is generated.
    if (actionType === 'voice_summary') {
      const locDs = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.voice.toast_session_gone', undefined, locDs) } };
      }
      // 权限：仅 canTalk / canOperate 用户可点；其他人提示需授权（无声门会让人以为按钮坏了）。
      // 传 ds.chatType：p2pOpen 的 bot 在私聊里，对方点自己会话的卡片按钮应与其 talk 权一致
      // （仍不给 canOperate —— 管理类按钮另有 canOperate 闸）。
      if (!canTalk(ds.larkAppId, ds.chatId, operatorOpenId, undefined, undefined, ds.chatType)
        && !canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) {
        logger.info(`[${tag(ds)}] voice_summary blocked for unauthorized user: ${operatorOpenId ?? '?'}`);
        return { toast: { type: 'warning', content: t('card.voice.toast_need_auth', undefined, locDs) } };
      }
      // The summary covers the session's latest reply and goes where that reply
      // went (see voiceSummarySourceTurnId). The button carries the same source
      // as it stood when `botmux send` sent the card; a different one means an
      // input was recorded after the card, so its reply is not the one that
      // would be summarised, and the voice could land in another thread. Refuse
      // it before the dedupe read, so a card voiced earlier gets this answer
      // too. The stamp travels with the card and the source is persisted, so a
      // restart changes nothing. Cards without one (sent before the button
      // carried it, or into another session) keep the previous behaviour.
      const voiceRoutingSourceTurnId = voiceSummarySourceTurnId(ds);
      const cardSourceTurnId = typeof value?.source_turn_id === 'string' ? value.source_turn_id : undefined;
      if (cardSourceTurnId && voiceRoutingSourceTurnId && cardSourceTurnId !== voiceRoutingSourceTurnId) {
        logger.info(`[${tag(ds)}] voice_summary refused for a card sent before input ${voiceRoutingSourceTurnId}: ${cardSourceTurnId}`);
        return { toast: { type: 'warning', content: t('card.voice.toast_stale', undefined, locDs) } };
      }
      // Dedupe read BEFORE the busy guard: a card whose voice is already being
      // generated will have its worker back in `working`, so the busy guard would
      // otherwise shadow the "already on the way" hint with a misleading
      // "wait for idle" toast. Read first (correct message), guard second, and
      // only `add` after the guard so a genuinely-busy first click still doesn't
      // burn the dedupe key.
      const dedupeKey = cardMessageId ?? `${sessionAnchorId(ds)}::voice`;
      if (voicedCardIds.has(dedupeKey)) {
        return { toast: { type: 'info', content: t('card.voice.toast_already', undefined, locDs) } };
      }
      if (!isLiveWorkerIdleOrLimited(ds)) {
        logger.info(`[${tag(ds)}] voice_summary blocked because worker is busy: ${ds.lastScreenStatus ?? 'unknown'}`);
        return { toast: { type: 'warning', content: t('card.voice.toast_worker_busy', undefined, locDs) } };
      }
      if ((!ds.worker || ds.worker.killed) && hasProtectedSessionMutationOwnership(ds)) {
        logger.info(`[${tag(ds)}] voice_summary deferred behind durable opening ownership`);
        return { toast: { type: 'warning', content: t('card.voice.toast_worker_busy', undefined, locDs) } };
      }
      const instruction = voiceSummaryInstruction(locDs);
      const voiceInput = {
        content: instruction,
        codexAppInput: withCodexAppContext(
          { text: t('card.voice.user_message', undefined, locDs) },
          'botmux_voice_summary_instruction',
          instruction,
          'application',
        ),
      };
      // The voice summary is a turn of its own, opened like retry_last_task:
      // runner-framed CLIs (Antigravity ACP) refuse input without a turn id.
      // It summarises the last reply, so it takes that turn's destination
      // (the source retry_last_task replays). The latest chat turn is not a
      // substitute: a scheduled fire does not move it, so it can still name
      // an older thread than the reply being summarised.
      const voiceTurnId = `voice-${randomUUID()}`;
      const rollbackReplyRouting = inheritTurnReplyRouting(ds, voiceRoutingSourceTurnId, voiceTurnId);
      // `botmux send --voice` reads the turn's destination from the session
      // file: save it before the worker can act on the turn, and admit nothing
      // when that save fails.
      try {
        sessionStore.updateSession(ds.session);
      } catch (err) {
        rollbackReplyRouting();
        logger.warn(
          `[${tag(ds)}] voice_summary could not save its reply routing: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
        return { toast: { type: 'warning', content: t('card.voice.toast_worker_busy', undefined, locDs) } };
      }
      let accepted = false;
      try {
        if (ds.worker && !ds.worker.killed) accepted = sendWorkerInput(ds, voiceInput, voiceTurnId);
        else accepted = forkManualTurn(ds, voiceInput, voiceTurnId, forkWorker);
      } catch (err) {
        logger.warn(
          `[${tag(ds)}] voice_summary failed before acceptance: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!accepted) {
        rollbackReplyRouting();
        // Best effort: a row left behind only names a turn that never ran.
        try { sessionStore.updateSession(ds.session); }
        catch (err) {
          logger.warn(
            `[${tag(ds)}] voice_summary could not drop the refused turn's reply routing: `
            + `${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return { toast: { type: 'warning', content: t('card.voice.toast_worker_busy', undefined, locDs) } };
      }
      // Burn the replay key only after live IPC or the durable activation tail
      // accepted the exact instruction.
      voicedCardIds.add(dedupeKey);
      if (voicedCardIds.size > 5000) { voicedCardIds.clear(); voicedCardIds.add(dedupeKey); }
      logger.info(`[${tag(ds)}] voice_summary triggered by ${operatorOpenId ?? '?'}`);
      return { toast: { type: 'success', content: t('card.voice.toast_wait', undefined, locDs) } };
    }

    // 「在本群关闭/开启替身模式」：per-bot + per-chat 运行态开关。按钮值携带目标
    // desired，写入按目标而不是翻转；重复点击/重投幂等。权限由 SENSITIVE_CARD_ACTIONS
    // 的 canOperate 门在入口执行，最终写入段再核对一次。
    if (actionType === 'toggle_substitute') {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds || !larkAppId || !cardMessageId) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, loc) } };
      }
      const receivedAppId = larkAppId;
      const receivedChatId = ds.chatId;
      const receivedSessionId = ds.session.sessionId;
      const reject = (content: string) => substituteToggleRejection(content, {
        appId: receivedAppId,
        operatorOpenId,
      });

      if (receivedAppId !== ds.larkAppId) {
        return reject(t('card.substitute.stale_card', undefined, loc));
      }
      const desired = value?.desired;
      if (desired !== 'on' && desired !== 'off') {
        // Missing/invalid desired means an old or crafted card. Never blind-toggle.
        return reject(t('card.substitute.stale_card', undefined, loc));
      }
      if (cardMessageId !== ds.streamCardId) {
        return reject(t('card.substitute.stale_card', undefined, loc));
      }

      // Trusted card placement: action.value is client-roundtripped data, so ask
      // Lark which chat actually contains the clicked message.
      let actualChatId: string | undefined;
      try {
        const detail = await getMessageDetail(receivedAppId, cardMessageId);
        actualChatId = detail?.items?.[0]?.chat_id;
      } catch (err) {
        logger.warn(`[substitute-card] message detail probe failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (actualChatId !== receivedChatId) {
        return reject(t('card.substitute.stale_card', undefined, loc));
      }

      // Strict chat mode only. getChatMode()'s lenient unknown→group fallback is
      // NOT proof of a supported group mode, so it cannot authorize the write.
      const strictMode = await getChatModeStrict(receivedAppId, receivedChatId);
      if (strictMode === 'unknown') {
        return reject(t('card.substitute.mode_unknown', undefined, loc));
      }
      if (strictMode === 'p2p') {
        return reject(t('cmd.substitute.unsupported', undefined, loc));
      }

      // Final write section: no awaits inside. All external lookups above may
      // have raced a card replacement, session transfer/close, permission change
      // or live config edit — re-verify everything against the captured identity.
      const mutation = await tryWithBotTurnMutation(receivedAppId, 1000, ():
        | { ok: true }
        | { ok: false; key: string } => {
        const current = [...activeSessions.values()].find(
          candidate => candidate.session.sessionId === receivedSessionId
            && candidate.larkAppId === receivedAppId,
        );
        if (!current || current !== ds) return { ok: false, key: 'card.substitute.stale_card' };
        if (activeSessions.get(activeSessionKey(current)) !== current) {
          return { ok: false, key: 'card.substitute.stale_card' };
        }
        if (current.session.status !== 'active') return { ok: false, key: 'card.substitute.stale_card' };
        if (current.chatId !== receivedChatId) return { ok: false, key: 'card.substitute.stale_card' };
        if (current.streamCardId !== cardMessageId) return { ok: false, key: 'card.substitute.stale_card' };
        if (isSessionTransferring(current)) return { ok: false, key: 'card.substitute.stale_card' };
        if (!canOperate(receivedAppId, receivedChatId, operatorOpenId)) {
          return { ok: false, key: 'cmd.substitute.owner_only' };
        }
        const liveCfg = resolveEffectiveSubstituteMode(receivedAppId);
        if (liveCfg?.enabled !== true) return { ok: false, key: 'cmd.substitute.unsupported' };
        if (liveCfg.excludedChats?.includes(receivedChatId)) {
          return { ok: false, key: 'cmd.substitute.blocked' };
        }
        if (liveCfg.chats?.length && !liveCfg.chats.includes(receivedChatId)) {
          return { ok: false, key: 'card.substitute.out_of_scope' };
        }
        // Final strict-mode evidence: the earlier query is only a fast reject.
        // Another confirmed chat.get may have changed the shared cache while we
        // waited for the mutation gate, so re-read the current strict source and
        // never write based on the pre-await snapshot.
        const liveStrictMode = getCachedChatModeStrict(receivedAppId, receivedChatId);
        if (!liveStrictMode) return { ok: false, key: 'card.substitute.mode_unknown' };
        if (liveStrictMode === 'p2p') return { ok: false, key: 'cmd.substitute.unsupported' };
        try {
          setSubstituteEnabledForChat(receivedAppId, receivedChatId, desired === 'on');
        } catch (err) {
          logger.warn(
            `[substitute-card] save failed: app=${receivedAppId} chat=${receivedChatId} `
            + `desired=${desired}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return { ok: false, key: 'card.substitute.save_failed' };
        }
        return { ok: true };
      });
      if (!mutation.acquired) {
        return reject(t('card.substitute.busy', undefined, loc));
      }
      if (!mutation.value.ok) {
        return reject(t(mutation.value.key, undefined, loc));
      }

      logger.info(
        `[substitute-card] ${desired === 'on' ? 'enabled' : 'disabled'} by ${operatorOpenId ?? '?'} `
        + `app=${receivedAppId} chat=${receivedChatId} card=${cardMessageId.substring(0, 12)}`,
      );
      return {
        toast: {
          type: 'success',
          content: t(desired === 'on' ? 'cmd.substitute.updated_on' : 'cmd.substitute.updated_off', undefined, loc),
        },
        card: { type: 'raw' as const, data: JSON.parse(buildStreamingCardJson(ds)) },
      };
    }

    // 「⏲️ 闲置自动压缩：开/关」：本会话 opt-in（core/idle-auto-compact.ts）。按钮值带目标
    // 状态 desired，旧卡片重复点击幂等；设置落在会话行上，daemon 重启后仍生效。
    if (actionType === 'toggle_idle_compact') {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, loc) } };
      }
      // canOperate is enforced by the sensitive-action gate (card-action-routes.ts).
      if (!sessionSupportsIdleAutoCompact(ds)) {
        return { toast: { type: 'warning', content: t('card.idle_compact.unsupported', undefined, loc) } };
      }
      const enabled = value?.desired === 'on'
        ? true
        : value?.desired === 'off' ? false : !isIdleAutoCompactEnabled(ds.session);
      const previous = ds.session.idleAutoCompact ? { ...ds.session.idleAutoCompact } : undefined;
      const setting = applyIdleAutoCompactSetting(ds.session, { enabled });
      try {
        sessionStore.updateSession(ds.session);
      } catch (err) {
        if (previous) ds.session.idleAutoCompact = previous;
        else delete ds.session.idleAutoCompact;
        logger.warn(`[${tag(ds)}] toggle_idle_compact save failed: ${err instanceof Error ? err.message : String(err)}`);
        return { toast: { type: 'warning', content: t('card.idle_compact.save_failed', undefined, loc) } };
      }
      logger.info(`[${tag(ds)}] idle auto-compact ${enabled ? 'on' : 'off'} via card by ${operatorOpenId ?? '?'}`);
      return {
        toast: {
          type: 'success',
          content: enabled
            ? t('card.idle_compact.enabled', { minutes: idleAutoCompactMinutes(setting) }, loc)
            : t('card.idle_compact.disabled', undefined, loc),
        },
        ...(cardMessageId && ds.streamCardId === cardMessageId ? {
          card: { type: 'raw' as const, data: JSON.parse(buildStreamingCardJson(ds, ds.session.suspendedColdResume ? 'idle' : undefined)) },
        } : {}),
      };
    }

    // 「🗜️ 缓存过期自动压缩：开/关」：本会话 opt-in（core/kimi-cache-expiry.ts，仅 Kimi Code）。
    // 与闲置自动压缩同形：按钮值带目标状态 desired、旧卡重复点击幂等、设置落在会话行上；
    // 存盘成功后推给活 worker，换代的 worker 从 init 读到同一设置。
    if (actionType === 'toggle_kimi_expiry_compact') {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, loc) } };
      }
      // canOperate is enforced by the sensitive-action gate (card-action-routes.ts).
      if (!sessionSupportsKimiCacheExpiryAutoCompact(ds)) {
        return { toast: { type: 'warning', content: t('card.kimi_expiry_compact.unsupported', undefined, loc) } };
      }
      const enabled = value?.desired === 'on'
        ? true
        : value?.desired === 'off' ? false : !isKimiCacheExpiryAutoCompactEnabled(ds.session);
      const previous = applyKimiCacheExpiryAutoCompact(ds.session, enabled);
      try {
        sessionStore.updateSession(ds.session);
      } catch (err) {
        if (previous) ds.session.kimiCacheExpiryAutoCompact = previous;
        else delete ds.session.kimiCacheExpiryAutoCompact;
        logger.warn(`[${tag(ds)}] toggle_kimi_expiry_compact save failed: ${err instanceof Error ? err.message : String(err)}`);
        return { toast: { type: 'warning', content: t('card.kimi_expiry_compact.save_failed', undefined, loc) } };
      }
      sendKimiCacheExpiryAutoCompactSetting(ds, enabled);
      logger.info(`[${tag(ds)}] Kimi cache-expiry auto-compact ${enabled ? 'on' : 'off'} via card by ${operatorOpenId ?? '?'}`);
      return {
        toast: {
          type: 'success',
          content: t(enabled ? 'card.kimi_expiry_compact.enabled' : 'card.kimi_expiry_compact.disabled', undefined, loc),
        },
        ...(cardMessageId && ds.streamCardId === cardMessageId ? {
          card: { type: 'raw' as const, data: JSON.parse(buildStreamingCardJson(ds, ds.session.suspendedColdResume ? 'idle' : undefined)) },
        } : {}),
      };
    }

    if (ds && (actionType === 'session_effort_pick' || actionType === 'session_model_pick'
      || actionType === 'reply_model_pick' || actionType === 'session_model_unpin')
      && (value.claude_settings_version !== undefined || sessionUsesClaudeCode(ds))) {
      const loc = localeForBot(ds.larkAppId);
      const warning = (key: string) => ({ toast: { type: 'warning', content: t(key, undefined, loc) } });
      const pickerAction = value.picker_action;
      const privateRecipient = value.private_recipient;
      if (!sessionUsesClaudeCode(ds) || !operatorOpenId || (pickerAction !== 'reply_model_pick' && pickerAction !== 'session_model_pick')
        || (privateRecipient !== undefined && (privateRecipient !== operatorOpenId || ds.scope !== 'chat' || ds.chatType === 'p2p'))
        || !cardMessageId || value.claude_settings_version !== claudeSettingsPickerVersion(ds)) {
        return warning('card.session_settings.stale');
      }
      const changingModel = actionType === 'session_model_pick' || actionType === 'reply_model_pick';
      if (changingModel && actionType !== pickerAction) return warning('card.session_settings.stale');
      const selected = typeof action?.option === 'string' ? action.option : '';
      const selection = await sessionModelPickerData(ds, { includeLoad: false });
      const { models, modelLabels: selectionModelLabels } = selection;
      const mutation = await tryWithBotTurnMutation(ds.larkAppId, 1000, () => {
        const current = getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType);
        const currentConfig = getBot(ds.larkAppId).config;
        if (current !== ds || value.session_id !== ds.session.sessionId
          || !sessionUsesClaudeCode(ds)
          || value.lark_app_id !== ds.larkAppId || value.chat_id !== ds.chatId || rootId !== sessionAnchorId(ds)
          || !canOperate(ds.larkAppId, ds.chatId, operatorOpenId, data?.operator?.union_id)
          || !validatePrincipalLaneCardActionAuthority(ds, cardMessageId, activeSessions)
          || (pickerAction === 'reply_model_pick' && currentConfig.replyCardActions !== true)
          || (changingModel && !selection.canApply())
          || value.claude_settings_version !== claudeSettingsPickerVersion(ds)) return 'card.session_settings.stale';
        if (!supportsClaudeSessionSettings(ds)) return 'card.session_settings.unsupported';
        if (!canSaveClaudeSessionSettings(ds)) return 'card.session_settings.busy';
        try {
          if (actionType === 'session_effort_pick') {
            const control = sessionReasoningControl(ds);
            if (control?.claude?.disabledBy) return `card.effort.claude_${control.claude.disabledBy}_override`;
            const result = setSessionReasoningEffort(ds, selected, { source: 'card', setBy: operatorOpenId });
            return result === 'saved' ? undefined : `card.effort.${result}`;
          }
          if (changingModel && (!models.includes(selected) || !MODEL_SLUG_PATTERN.test(selected)
            || validateModelPin({ model: selected }, { cliId: 'claude-code', backendType: ds.initConfig?.backendType ?? ds.session.backendType }))) {
            return 'card.reply_actions.model_unsupported';
          }
          // R18：mutation 锁内用新鲜 settings 快照复核 replace 名单，堵住点击
          // 解析后 append→replace 翻转仍把旧内置模型写入 pin 的窗口。
          if (changingModel) {
            const freshStrict = readSessionStrictModels(ds);
            if (freshStrict && !freshStrict.includes(selected)) return 'card.models.changed';
          }
          const pin = ds.session.modelPin;
          if (!changingModel && (!pin || value.expected_pin_set_at !== pin.setAt)) return 'card.session_settings.stale';
          // Claude's interactive commands can persist user-wide defaults. Use
          // the managed launch path for both model and effort preferences.
          writeSessionModelPin(ds, changingModel
            ? { model: selected, source: 'card', setBy: operatorOpenId, setAt: new Date().toISOString() }
            : undefined, { compareAndSet: true });
        } catch (error) {
          logger.warn(`[${tag(ds)}] Claude session settings save failed: ${String(error)}`);
          return 'card.session_settings.save_failed';
        }
      });
      if (!mutation.acquired) return warning('card.session_settings.busy');
      if (mutation.value === 'card.session_settings.stale') return warning(mutation.value);
      if (!mutation.value && actionType === 'session_effort_pick') {
        scheduleCardPatch(ds, buildStreamingCardJson(ds, ds.session.suspendedColdResume ? 'idle' : undefined), undefined, { userInitiated: true });
      }
      const pinView = changingModel ? resolveSessionModelPinView(ds, getBot(ds.larkAppId).config) : undefined;
      const feedback = mutation.value ? warning(mutation.value) : pinView?.shadowedBy ? warning('card.session_settings.shadowed') : {
        toast: { type: 'success', content: t('card.session_settings.saved', undefined, loc) },
      };
      if (!selection.isCurrent()) return feedback;
      const card = buildSessionModelPickerCard(ds, rootId, models, ds.activeModel ?? ds.session.model, loc, pickerAction,
        undefined, privateRecipient, selectionModelLabels);
      if (!privateRecipient) return { ...feedback, card: { type: 'raw' as const, data: JSON.parse(card) } };
      const refreshVersion = claudeSettingsPickerVersion(ds);
      return { ...feedback, afterAck: async () => {
        if (!canOperate(ds.larkAppId, ds.chatId, operatorOpenId, data?.operator?.union_id)
          || getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType) !== ds
          || claudeSettingsPickerVersion(ds) !== refreshVersion || !selection.isCurrent()) return;
        // The ephemeral delivery API only supports send and delete. Keep
        // the old picker visible if the replacement could not be delivered.
        await sendEphemeralCard(ds.larkAppId, ds.chatId, operatorOpenId, card);
        await deleteEphemeralCard(ds.larkAppId, cardMessageId, { acceptWithdrawn: true });
      } };
    }

    if (actionType === 'session_effort_pick' || actionType === 'session_effort_apply') {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      const warning = (key: string) => ({ toast: { type: 'warning', content: t(key, undefined, loc) } });
      if (!ds || !operatorOpenId) return warning('card.reply_actions.session_gone');
      let requested = false;
      const mutation = await tryWithBotTurnMutation(ds.larkAppId, 1000, () => {
        const current = getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType);
        const control = topicReasoningControl(ds);
        if (current !== ds || ds.session.status !== 'active' || value.lark_app_id !== ds.larkAppId
          || value.chat_id !== ds.chatId || rootId !== sessionAnchorId(ds)
          || value.worker_generation !== String(ds.workerGeneration ?? 0) || value.cli_generation !== String(ds.cliReadyGeneration ?? 0)
          || !canOperate(ds.larkAppId, ds.chatId, operatorOpenId) || !control
          || value.expected_model !== control.model
          || value.expected_effort !== (ds.session.topicReasoningEffort?.effort ?? '')
          || value.expected_effort_model !== (ds.session.topicReasoningEffort?.model ?? '')) return 'stale' as const;
        if (actionType === 'session_effort_pick') return setTopicReasoningEffort(ds, action?.option, { source: 'card', setBy: operatorOpenId });
        const selected = ds.session.topicReasoningEffort;
        if (!selected || value.effort !== selected.effort || !control.choices.includes(selected.effort)) return 'invalid' as const;
        if (!sessionAcceptsDirectCommand(ds) || isSessionRestartInFlight(ds)) return 'busy' as const;
        if (!ds.session.cliSessionId) return 'unsupported' as const;
        const cliName = sessionCliDisplayName(ds);
        const result = requestSessionRestart(ds, {
          source: 'card',
          notify: restartStatusCardNotifier({
            larkAppId: ds.larkAppId,
            sessionId: ds.session.sessionId,
            render: status => buildRestartStatusCard({
              status, cliName, source: 'effort', locale: loc,
              ...(status === 'cancelled' ? {} : { body: t(`card.topic_effort.restart_${status}`, undefined, loc) }),
            }),
            post: card => sessionReply(rootId, card, 'interactive'),
          }),
        }, { topicEffort: { model: control.model, effort: selected.effort, nativeSessionId: ds.session.cliSessionId } });
        requested = !!result && !result.startFailure && !result.joined;
        return requested ? 'saved' as const : 'busy' as const;
      });
      if (!mutation.acquired) return warning('card.effort.busy');
      if (mutation.value !== 'saved') return warning(mutation.value === 'stale' ? 'card.topic_effort.stale' : `card.effort.${mutation.value}`);
      if (requested) return { toast: { type: 'info', content: t('card.topic_effort.restart_in_progress', undefined, loc) } };
      const { models, load, modelLabels } = await sessionModelPickerData(ds);
      if (getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType) !== ds
        || !canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) return warning('card.topic_effort.stale');
      return { toast: { type: 'success', content: t('card.topic_effort.saved', undefined, loc) },
        card: { type: 'raw' as const, data: JSON.parse(buildSessionModelPickerCard(ds, rootId, models,
          ds.activeModel ?? ds.session.model, loc, 'session_model_pick', load, undefined, modelLabels)) } };
    }

    if (actionType === 'set_reasoning_effort') {
      const fromReply = value.reply_effort_nonce !== undefined;
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      const warning = (key: string) => ({
        toast: { type: 'warning', content: t(key, undefined, loc) },
        // A rejected dropdown selection must not keep displaying the unsaved value.
        ...(ds && ds.streamCardId === cardMessageId && !isStreamingCardParkedOrPending(ds) ? {
          card: { type: 'raw' as const, data: JSON.parse(buildStreamingCardJson(ds, ds.session.suspendedColdResume ? 'idle' : undefined)) },
        } : {}),
      });
      if (!ds || !operatorOpenId || !canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) {
        return warning('card.effort.unavailable');
      }
      const mutation = await tryWithBotTurnMutation(ds.larkAppId, 1000, () => {
        const current = getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType);
        if (current !== ds || value.session_id !== ds.session.sessionId || !cardMessageId) return 'stale' as const;
        if (fromReply) {
          if (hasProtectedSessionMutationOwnership(ds)) return 'busy' as const;
          const target = ds.replyEffortTarget;
          if (!target || target.messageId !== cardMessageId || target.nonce !== value.reply_effort_nonce
            || target.workerGeneration !== ds.workerGeneration || target.nativeId !== ds.session.cliSessionId
            || larkAppId !== ds.larkAppId || rootId !== sessionAnchorId(ds)) return 'stale' as const;
        } else if (cardMessageId !== ds.streamCardId || value.card_nonce !== ds.streamCardNonce
          || isStreamingCardParkedOrPending(ds)) return 'stale' as const;
        const control = sessionReasoningControl(ds);
        if (fromReply && !control?.inline) return 'unsupported' as const;
        if (!control) return 'unsupported' as const;
        if ((control.claude || control.inline) && (!canOperate(ds.larkAppId, ds.chatId, operatorOpenId)
          || !validatePrincipalLaneCardActionAuthority(ds, cardMessageId, activeSessions))) return 'unavailable' as const;
        if (control.claude?.disabledBy) return `claude_${control.claude.disabledBy}_override` as const;
        const expectedEffort = control.claude || control.onlyloops || control.inline ? control.selected : ds.session.reasoningEffort;
        // Reply bodies are not rebuilt after a successful pick, so their frozen
        // expected_effort is not a current-state CAS. The reply nonce/message,
        // generation/native id, model and current choices still fence freshness;
        // the bot mutation gate serializes picks and the latest user choice wins.
        if ((!fromReply && value.expected_effort !== (expectedEffort ?? ''))
          || (control.inline && (value.cli_id !== control.inline.cli || value.expected_model !== control.inline.model))
          || (control.claude && value.expected_model !== control.claude.model)) return 'stale' as const;
        const effort = control.choices.find(choice => choice === data.action?.option);
        if (!effort) return 'invalid' as const;
        if (control.inline?.cli === 'antigravity') {
          try {
            const saved = setSessionReasoningEffort(ds, effort, { source: 'card', setBy: operatorOpenId });
            return saved === 'saved' ? 'claude_saved' as const : saved;
          } catch {
            return 'claude_save_failed' as const;
          }
        }
        if (control.claude) {
          try {
            const result = setSessionReasoningEffort(ds, effort, { source: 'card', setBy: operatorOpenId });
            if (result !== 'saved') return result;
          } catch (error) {
            logger.warn(`[${tag(ds)}] Claude session effort save failed: ${String(error)}`);
            return 'claude_save_failed' as const;
          }
          if (!control.claude.applyNow) return 'claude_saved' as const;
          // The pick is stored on this session only (never the CLI's user-wide
          // default). Apply it with the same in-place reload as the topic-effort
          // card: --resume keeps the conversation, --effort carries the choice.
          // Anything that a reload would break leaves it saved for next launch.
          if (!ds.worker || ds.worker.killed) return 'claude_saved' as const;
          if (!sessionReasoningControl(ds)?.pending) return 'claude_unchanged' as const;
          if ((ds.backgroundTaskCount ?? 0) > 0) return 'claude_saved_background' as const;
          if (!ds.session.cliSessionId || isSessionRestartInFlight(ds) || missingStartDir(ds)) return 'claude_saved' as const;
          // A command typed a moment ago (or a passthrough cascade) has not
          // settled yet: a reload now would cut it off.
          if (!liveSessionAtTurnBoundary(ds)) return 'claude_saved' as const;
          const cliName = sessionCliDisplayName(ds);
          const restart = requestSessionRestart(ds, {
            source: 'card',
            notify: restartStatusCardNotifier({
              larkAppId: ds.larkAppId,
              sessionId: ds.session.sessionId,
              render: status => buildRestartStatusCard({
                status, cliName, source: 'effort', locale: loc,
                ...(status === 'cancelled' ? {} : { body: t(`card.topic_effort.restart_${status}`, undefined, loc) }),
              }),
              post: card => sessionReply(rootId, card, 'interactive'),
            }),
          }, { preserveClaudeAdvisor: true });
          if (!restart || restart.startFailure || restart.joined) return 'claude_saved' as const;
          logger.info(`[${tag(ds)}] Claude session effort ${effort} saved; in-place reload requested`);
          return 'claude_restarting' as const;
        }
        // Keep the verified cold-start path for suspended sessions and wrappers.
        // Live sessions share their receipt-confirmed /effort transport.
        const worker = ds.worker;
        if (!worker || worker.killed || (ds.initConfig ?? ds.session).wrapperCli) {
          return setSessionReasoningEffort(ds, effort, { source: 'card', setBy: operatorOpenId });
        }
        const generation = ds.workerGeneration;
        const sessionGeneration = ds.session.workerGeneration;
        const nativeId = ds.session.cliSessionId;
        const onlyloops = !!control.onlyloops;
        const stillCurrent = () => getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType) === ds
          && ds.worker === worker && ds.workerGeneration === generation
          && ds.session.workerGeneration === sessionGeneration
          && ((onlyloops && nativeId === undefined) || ds.session.cliSessionId === nativeId) && ds.session.status === 'active';
        const notify = async (result: import('../../types.js').CodexAppEffortResult) => {
          if (!stillCurrent()) return;
          scheduleCardPatch(ds, buildStreamingCardJson(ds), undefined, { userInitiated: true });
          const key = onlyloops && result.status === 'unavailable' ? 'cmd.effort.onlyloops_unavailable'
            : onlyloops && (result.status === 'applied' || result.status === 'future_only') ? 'cmd.effort.cli_next_turn'
            : result.reason ? `cmd.effort.${result.reason}`
            : result.status === 'invalid' && !result.choices?.length
              ? 'cmd.effort.invalid_without_choices' : `cmd.effort.${result.status}`;
          const text = t(key, { effort, choices: result.choices?.join(', ') ?? '' }, loc);
          await privateNotice(ds, rootId, operatorOpenId, text, 'text');
        };
        // Native menu navigation or ACP may take seconds. Acknowledge the card callback
        // and release the bot mutation gate before waiting for the CLI receipt.
        const app = control.inline?.cli === 'codex-app';
        // The pool admits one native effort RPC per session. Do not acknowledge
        // a newer pick as "updating" when that gate will reject it unseen.
        if (app && isSessionEffortChangeInFlight(ds)) return 'busy' as const;
        const update = app ? updateCodexAppEffort : onlyloops ? updateOnlyLoopsEffort : updateCodexCliEffort;
        void update(ds, effort, undefined, () => stillCurrent() && canOperate(ds.larkAppId, ds.chatId, operatorOpenId), { source: 'card', setBy: operatorOpenId }).then(notify).catch(error => {
          logger.warn(`[${tag(ds)}] Card effort update failed: ${String(error)}`);
        });
        return app ? 'app_updating' as const : onlyloops ? 'onlyloops_updating' as const : 'updating' as const;
      });
      if (!mutation.acquired) return warning('card.effort.busy');
      if (mutation.value === 'app_updating' || mutation.value === 'updating' || mutation.value === 'onlyloops_updating') return {
        toast: { type: 'info', content: t(`card.effort.${mutation.value}`, undefined, loc) },
      };
      if (mutation.value !== 'saved' && mutation.value !== 'claude_saved' && mutation.value !== 'claude_restarting'
        && mutation.value !== 'claude_saved_background' && mutation.value !== 'claude_unchanged') return warning(`card.effort.${mutation.value}`);
      return {
        toast: { type: 'success', content: t(`card.effort.${mutation.value}`, undefined, loc) },
        ...(fromReply ? {} : { card: { type: 'raw' as const, data: JSON.parse(buildStreamingCardJson(ds, ds.session.suspendedColdResume ? 'idle' : undefined)) } }),
      };
    }

    // Claude Code Advisor picker: saved on this session only (never the CLI's
    // user-wide default), applied by an in-place reload now or at the next
    // settled turn boundary (core/claude-advisor-apply.ts).
    if (actionType === 'set_claude_advisor') {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      const freshCard = () => (ds && ds.streamCardId === cardMessageId && !isStreamingCardParkedOrPending(ds) ? {
        card: { type: 'raw' as const, data: JSON.parse(buildStreamingCardJson(ds, ds.session.suspendedColdResume ? 'idle' : undefined)) },
      } : {});
      // A rejected pick must not keep displaying the unsaved value.
      const warning = (key: string) => ({ toast: { type: 'warning', content: t(key, undefined, loc) }, ...freshCard() });
      if (!ds || !operatorOpenId || !canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) {
        return warning('card.advisor.unavailable');
      }
      const mutation = await tryWithBotTurnMutation(ds.larkAppId, 1000, () => {
        const current = getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType);
        if (current !== ds || value.session_id !== ds.session.sessionId
          || !cardMessageId || cardMessageId !== ds.streamCardId
          || value.card_nonce !== ds.streamCardNonce
          || isStreamingCardParkedOrPending(ds)) return 'stale' as const;
        const control = claudeAdvisorControl(ds);
        if (!control) return 'unsupported' as const;
        if (!validatePrincipalLaneCardActionAuthority(ds, cardMessageId, activeSessions)) return 'unavailable' as const;
        if (value.expected_advisor !== control.selected) return 'stale' as const;
        // Picking the pending choice again asks for a new reload; any other
        // pick is saved first.
        if (data.action?.option !== control.selected || !control.pending) {
          let saved: ReturnType<typeof setSessionClaudeAdvisor>;
          try {
            saved = setSessionClaudeAdvisor(ds, data.action?.option, { setBy: operatorOpenId });
          } catch (error) {
            logger.warn(`[${tag(ds)}] Advisor choice save failed: ${String(error)}`);
            return 'save_failed' as const;
          }
          if (saved !== 'saved') return saved;
        }
        forgetClaudeAdvisorApplyAttempt(ds);
        // Back to what the process runs. A reload already on its way may still
        // carry the earlier pick; the turn boundary after it brings it back.
        if (!claudeAdvisorControl(ds)?.pending) return isSessionRestartInFlight(ds) ? 'saved_waiting' as const : 'unchanged' as const;
        const applied = applyPendingClaudeAdvisor(ds, {
          postCard: (_ds, root, card) => sessionReply(root, card, 'interactive'),
          log: (_ds, line) => logger.info(`[${tag(ds)}] ${line}`),
        }, rootId);
        return applied === 'restarting' ? 'restarting' as const
          : applied === 'waiting' ? 'saved_waiting' as const : 'saved_next_start' as const;
      });
      if (!mutation.acquired) return warning('card.advisor.busy');
      if (mutation.value !== 'restarting' && mutation.value !== 'saved_waiting'
        && mutation.value !== 'saved_next_start' && mutation.value !== 'unchanged') return warning(`card.advisor.${mutation.value}`);
      return {
        toast: { type: 'success', content: t(`card.advisor.${mutation.value}`, undefined, loc) },
        ...freshCard(),
      };
    }

    if (actionType === 'restart' && ds) {
      // Recheck ownership even for stale or forged card callbacks.
      const locDs = localeForBot(ds.larkAppId);
      if (blocksAdoptRestart(ds)) {
        logger.warn(`[${tag(ds)}] Rejected restart on protected adopt session`);
        await sessionReply(rootId, t('card.action.adopt_no_restart', undefined, locDs));
        return;
      }
      // New remote cards omit this button, but old/stale cards remain
      // clickable. Surface the same explicit close-and-recreate guidance as
      // /restart. This must cover EVERY remote backend: unlike riff (whose
      // worker refuses restart), a mojo worker EXECUTES restart — its teardown
      // cancels the remote session and cold-boots a context-less replacement —
      // so a riff-only guard here was a real user entry point into a silent
      // remote-session destruction (fourth-round review, gate 1).
      if (isRemoteBackendSession(ds)) {
        logger.warn(`[${tag(ds)}] Rejected restart on remote backend session`);
        const unsupported = t('cmd.restart.remote_unsupported', undefined, locDs);
        await privateNotice(ds, rootId, operatorOpenId, unsupported, 'text');
        return;
      }
      // Same as /restart: a session that cannot start where it is gets the
      // way to a directory, not a restart that would only be refused.
      if (await answerRestartWithoutWorkingDir(
        ds,
        content => privateNotice(ds, rootId, operatorOpenId, content, 'text'),
        { sessionReply: (rid, content, msgType) => sessionReply(rid, content, msgType), lastRepoScan },
      )) {
        return;
      }
      // Codex App: an accepted-but-unsettled dispatch still owns the turn route.
      // requestSessionRestart does not itself gate on dispatch ownership, so
      // reject here before the restart coordinator tears the worker down.
      if (hasNonActivationSessionMutationOwnership(ds)) {
        await sessionReply(
          rootId,
          restartBlockedMessage(ds),
        );
        return;
      }
      if (isSessionTransferring(ds)) {
        return {
          toast: {
            type: 'warning',
            content: t('cmd.session.transfer_in_progress', undefined, locDs),
          },
        };
      }
      const cliName = sessionCliDisplayName(ds);
      logger.info(`[${tag(ds)}] Correlated restart via card button`);
      requestSessionRestart(ds, {
        source: 'card',
        notify: restartStatusCardNotifier({
          larkAppId: ds.larkAppId,
          sessionId: ds.session.sessionId,
          render: status => buildRestartStatusCard({ status, cliName, source: 'card', locale: locDs }),
          post: card => sessionReply(rootId, card, 'interactive'),
        }),
      }, { allowUnconfirmedActivationReplay: true });
    }

    if (actionType === SESSION_ROTATE_CONFIRM_ACTION || actionType === SESSION_ROTATE_CANCEL_ACTION) {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds || !operatorOpenId || !deps.sessionRotation) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, loc) } };
      }
      const rotation = ds.session.rotation;
      const result = deps.sessionRotation.click(ds, value?.rotation_id, operatorOpenId,
        actionType === SESSION_ROTATE_CONFIRM_ACTION ? 'confirm' : 'cancel');
      if ((result !== 'confirmed' && result !== 'cancelled') || !rotation) {
        return { toast: { type: 'warning', content: t(`card.session_rotate.${result}`, undefined, loc) } };
      }
      logger.info(`[${tag(ds)}] session rotation ${result} by ${operatorOpenId}`);
      const { sessionRotation } = deps;
      const sessionId = ds.session.sessionId;
      return {
        card: { type: 'raw' as const, data: JSON.parse(buildSessionRotateCard({
          rootId: sessionAnchorId(ds), sessionId, rotation, phase: result,
        }, loc)) },
        // Closing can outlast the card ACK window; the daemon sweep also retries it.
        ...(result === 'confirmed' ? { afterAck: () => sessionRotation.advance(sessionId) } : {}),
      };
    }

    if (actionType === 'close') {
      // The reply-card menu's confirm button re-checks the live toggle: a card
      // left in history after the menu was turned off must not close.
      if (value?.menu_reply_card === '1') {
        const menuBotAppId = ds?.larkAppId ?? larkAppId;
        if (!menuBotAppId || getBot(menuBotAppId).config.replyCardActions !== true) {
          return { toast: { type: 'warning', content: t('card.reply_actions.disabled', undefined, localeForBot(larkAppId)) } };
        }
      }
      if (!ds) {
        // 会话已不在 activeSessions（已关过 / 卡片过期 / daemon 重启丢失）——点「关闭
        // 会话」却静默无反应会让人以为按钮坏了，给一条失败 toast（成功路径不弹，已关卡即反馈）。
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, localeForBot(larkAppId)) } };
      }
      // Compatibility only for confirmation cards already sent by an older
      // daemon. New cards never emit this marker; cancel must never become a
      // close merely because the session has since gone idle.
      if (value?.busy_close_cancel === '1') {
        if (value.visibility === 'private') return {};
        return {
          card: {
            type: 'raw' as const,
            data: JSON.parse(buildStreamingCardJson(
              ds,
              ds.session.suspendedColdResume ? 'idle' : undefined,
              sessionCloseBusyNow(ds),
            )),
          },
        };
      }
      // Historical cards can still carry the old `close` action. A shared
      // adopt must never interpret it as permission to terminate the source
      // conversation; treat it as "disconnect BotMux" just like /close does.
      if (isSharedAdoptSession(ds)) {
        const targetSessionId = ds.session.sessionId;
        const mutation = await tryWithBotTurnMutation(ds.larkAppId, SESSION_CLOSE_ADMISSION_TIMEOUT_MS, async () => {
          const current = [...activeSessions.values()].find(
            candidate => candidate.session.sessionId === targetSessionId,
          );
          if (!current || !isSharedAdoptSession(current)) return 'missing' as const;
          try {
            const result = await closeWorkerPoolSession(targetSessionId, { awaitWorkerExit: false });
            if (!result.ok) return 'refused' as const;
            return result.outcome === 'closed' ? 'closed' as const : 'residual' as const;
          } catch {
            return 'refused' as const;
          }
        });
        const locDs = localeForBot(ds.larkAppId);
        if (!mutation.acquired) return { toast: { type: 'warning', content: t('cmd.close.admission_busy', undefined, localeForBot(ds.larkAppId)) } };
        const disconnected = mutation.value;
        if (disconnected === 'missing') {
          return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, localeForBot(larkAppId)) } };
        }
        if (disconnected === 'refused') {
          await sessionReply(rootId, t('cmd.detach.failed', undefined, locDs));
          return;
        }
        if (disconnected === 'residual') {
          await sessionReply(rootId, t('cmd.detach.residual', undefined, locDs));
          return;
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
            locDs,
          ),
        );
        logger.info(`[${tag(ds)}] Historical close action treated as shared-adopt disconnect`);
        return;
      }
      const targetSessionId = ds.session.sessionId;
      const mutation = await tryWithBotTurnMutation(ds.larkAppId, SESSION_CLOSE_ADMISSION_TIMEOUT_MS, async () => {
        // Card payload roots survive transfers. Re-resolve by immutable session
        // id after draining admissions, then let the pool remove the target's
        // CURRENT activeSessionKey. Never delete the stale payload root, which
        // may now belong to an unrelated pending FIFO owner.
        const current = [...activeSessions.values()].find(
          candidate => candidate.session.sessionId === targetSessionId,
        );
        if (!current) return undefined;
        // The clicked card may predate a new turn, queued input, or background
        // tasks. Re-read all live evidence AFTER admissions have drained; the
        // native dialog's marker and the existing menu confirmation are the only
        // exemptions. Shared-adopt disconnects take the separate non-destructive
        // branch above and never need this kill-session confirmation.
        const busy = closeBusyAlreadyConfirmed(value) ? undefined : sessionCloseBusyNow(current);
        if (busy) return { status: 'busy_confirmation_required' as const, current, busy };
        const botCfg = getBot(current.larkAppId).config;
        // Build the closed card BEFORE closeWorkerPoolSession — it reads the
        // live session's identity off `current`.
        const card = await buildClosedSessionCardAsync(current, localeForBot(current.larkAppId));
        // The clicked card IS the live streaming card in the common in-thread
        // (non-private) case. When so, patch it in place via the callback return
        // below instead of sending a separate closed card — a stray extra card
        // (and its now-dead buttons) is what we're avoiding. Only when the
        // clicked message is that streaming card and we're not in private mode.
        const patchClickedCardInPlace = !!cardMessageId
          && cardMessageId === current.streamCardId
          && (authorizedPersonalOwnerDmAction || (value?.visibility !== 'private' && !botCfg.privateCard));
        let closeResult;
        const onArchiveError = (error: unknown) => {
          if (!authorizedPersonalOwnerDmAction) {
            return sessionReply(rootId, `⚠️ Botmux 会话已关闭，Codex 归档失败：${error}`);
          }
          const publication = ds.session.ownerDmStreamCard;
          if (!publication || publication.messageId !== cardMessageId
            || publication.ownerOpenId !== operatorOpenId
            || (publication.nonce && publication.nonce !== value?.card_nonce)) {
            return Promise.reject(new Error('personal substitute owner archive notice publication mismatch'));
          }
          // This is a close-derived notification only, not another card action.
          // Re-prove the exact closed row at write time without requiring active.
          return sendUserMessage(ds.larkAppId, operatorOpenId!,
            `⚠️ Botmux 会话已关闭，Codex 归档失败：${error}`, 'text', undefined, undefined, {
              beforeWrite: () => {
                const stored = sessionStore.getSession(targetSessionId);
                if (!stored || stored.status !== 'closed' || stored.larkAppId !== ds.larkAppId
                  || (stored.ownerDmStreamCard && stored.ownerDmStreamCard.messageId !== publication.messageId)) {
                  throw new Error('personal substitute owner archive notice closed-session mismatch');
                }
              },
            });
        };
        try {
          // Don't await the worker exiting — a busy CLI only dies at the ~7s
          // SIGKILL backstop, which blows past Lark's ~3s card-ACK window and
          // surfaces the client-side "code: 300000" toast. The logical close is
          // synchronous; the worker is killed in the background.
          closeResult = await closeWorkerPoolSession(targetSessionId, {
            awaitWorkerExit: false,
            cardVisibility: authorizedPersonalOwnerDmAction ? 'public' : value?.visibility === 'private' ? 'private' : 'public',
            explicitClose: true,
            onArchiveError,
          });
        } catch (err) {
          logger.error(`[${tag(current)}] Refused close because backing teardown was not verified: ${err}`);
          return { status: 'teardown_failed' as const, err };
        }
        // Returned (not thrown) refusal: the remote session could not be proven
        // cancelled, so the row stays active. Sending the closed card here would
        // tell the user it is gone while it keeps running.
        if (!closeResult.ok) {
          logger.error(
            `[${tag(current)}] Refused close: remote cancellation not proven (${closeResult.error})`,
          );
          return { status: 'close_refused' as const, result: closeResult };
        }
        if (closeResult.outcome === 'closed_with_residual') {
          return {
            status: 'closed_with_residual' as const,
            current,
            botCfg,
            card,
            residual: closeResult.residual,
          };
        }
        return { status: 'closed' as const, current, botCfg, card, patchClickedCardInPlace };
      });
      if (!mutation.acquired) return { toast: { type: 'warning', content: t('cmd.close.admission_busy', undefined, localeForBot(ds.larkAppId)) } };
      const closed = mutation.value;
      if (!closed) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, localeForBot(larkAppId)) } };
      }
      if (closed.status === 'busy_confirmation_required') {
        const { current, busy } = closed;
        const loc = localeForBot(current.larkAppId);
        const privateSnapshot = value?.visibility === 'private';
        const patchable = !privateSnapshot && (
          !!current.session.principalLane
          || (!!cardMessageId && cardMessageId === current.streamCardId)
        );
        const feedback = privateSnapshot ? 'private' : patchable ? 'public' : 'unpatchable';
        return {
          toast: {
            type: 'warning' as const,
            content: busyCloseRefreshToast(busy, loc, feedback),
          },
          // Private one-shot snapshots cannot be PATCHed. Historical unmarked
          // off-current cards are also handled conservatively because their
          // delivery channel is unknowable from the old callback value.
          ...(patchable
            ? {
                card: {
                  type: 'raw' as const,
                  data: JSON.parse(buildStreamingCardJson(
                    current,
                    current.session.suspendedColdResume ? 'idle' : undefined,
                    busy,
                  )),
                },
              }
            : {}),
        };
      }
      if (closed.status === 'teardown_failed') {
        return {
          toast: {
            type: 'warning',
            content: `会话关闭失败：${closed.err instanceof Error ? closed.err.message : String(closed.err)}`,
          },
        };
      }
      if (closed.status === 'closed_with_residual') {
        // Closed locally, with a residual. A LOCAL-subtree residual has no taskId,
        // so the old wording rendered "远端会话 undefined 未被取消" and pointed the
        // operator at a nonexistent remote session (round-11 P1-2).
        const legacyTMates = closed.residual.reason === LEGACY_TMATES_RESIDUAL_REASON;
        if (legacyTMates) {
          // A card toast has no durable message id, so do not ack it as an IM
          // delivery. Reconcile unconditionally: the shared pump will deliver
          // and acknowledge the outbox, or retire an already-acked stale timer.
          scheduleLegacyTMatesRetirementRetry(targetSessionId);
        }
        return {
          toast: {
            type: 'warning',
            content: legacyTMates
              ? `会话已在本地关闭。${closeResidualClause(closed.residual)}`
              : closeResidualIsLocal(closed.residual)
                ? `会话已在本地关闭、远端会话已取消，但本机可能残留带凭证子进程未确认终止`
                  + `（${describeCloseResidual(closed.residual)}），请人工核查该主机进程。`
                : `会话已在本地关闭，但远端会话 ${closed.residual.taskId} 未被取消`
                  + '（控制面无法验证），需要人工清理。',
          },
        };
      }
      if (closed.status === 'close_refused') {
        const locClose = localeForBot(larkAppId);
        return {
          toast: {
            type: 'warning',
            content: closed.result.taskId
              ? t('card.action.close_refused_with_task', {
                  error: closed.result.error,
                  taskId: closed.result.taskId,
                }, locClose)
              : t('card.action.close_refused', { error: closed.result.error }, locClose),
          },
        };
      }
      const { current, botCfg, card, patchClickedCardInPlace } = closed;
      // The closed card carries session title / CLI name / workingDir / resume
      // command. In private-card mode those must not leak to the group — send the
      // closed card ephemeral to the same owner audience instead. No group
      // fallback on failure (privacy wins; the session is already closed).
      // `value.visibility === 'private'` pins the decision to the card that was
      // clicked, so a card built in private mode stays ephemeral even if the
      // bot's `privateCard` config was turned off in the meantime.
      // A personal owner-DM card is the exception: its closed state must patch
      // that exact DM card even when botCfg.privateCard is enabled, never fan
      // an ephemeral closed card back into the source group or other operators.
      if (!authorizedPersonalOwnerDmAction && (value?.visibility === 'private' || botCfg.privateCard)) {
        const audience = resolvePrivateCardAudience(current);
        for (const openId of audience) {
          await sendEphemeralCard(current.larkAppId, current.chatId, openId, card).catch(err =>
            logger.warn(`[${tag(current)}] private close card ephemeral send to ${openId.substring(0, 8)}… failed: ${err}`));
        }
        logger.info(`[${tag(current)}] Closed via card button (private close card → ${audience.length} owner(s))`);
      } else {
        if (patchClickedCardInPlace) {
          // Return the closed card as the callback response → Lark patches the
          // just-clicked streaming card in place (no delete, no separate send,
          // no "code: 300000" race). The "等待输入" card becomes the closed card
          // with its now-dead buttons removed.
          logger.info(`[${tag(current)}] Closed via card button (in-place patch)`);
          return JSON.parse(card);
        }
        await privateNotice(current, rootId, operatorOpenId, card, 'interactive');
        logger.info(`[${tag(current)}] Closed via card button`);
      }
    }

    if (actionType === 'resume') {
      const targetSessionId = value?.session_id;
      const locDsResume = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!targetSessionId) {
        await sessionReply(rootId, t('card.action.resume_missing_session_id', undefined, locDsResume));
      } else {
        const result = await resumeSession(targetSessionId, activeSessions);
        if (result.ok) {
          const botCfgResume = getBot(result.ds.larkAppId).config;
          const cliName = sessionCliDisplayName(result.ds);
          // Distinguish "route reactivated" from "CLI history restored": when
          // the adapter can only resume a precise cliSessionId and none was
          // persisted, the next spawn starts a FRESH session — say so instead
          // of claiming history is back.
          const resumeMsg = resumeSuccessMessage(
            result, cliName, localeForBot(result.ds.larkAppId), dshRuntimeForSession(result.ds),
            resumeProbeEnvForSession(result.ds, botCfgResume),
            getSessionWorkingDir(result.ds),
            botCfgResume.suppressResumeSuccessNotice,
          );
          // Restore the ORIGINAL live streaming card (🖥️ header + usage line +
          // 显示输出/终端/操作链接/关闭会话) as a WITHDRAW-then-REPOST when live
          // cards are enabled. Card-off bots withdraw the stale closed card.
          // Ordering is load-bearing for two reasons:
          //   1) ACK the callback FIRST (bare `return` → empty ACK), THEN
          //      post/delete in the background — deleting the just-clicked card
          //      inside the callback response races it and triggers client
          //      "code: 300000".
          //   2) POST the fresh card BEFORE deleting the old one, so the thread
          //      never briefly shows zero cards (same invariant as park→recall).
          // Skip in private-card mode (clicked card may be an ephemeral snapshot).
          if (cardMessageId && value?.visibility !== 'private' && !botCfgResume.privateCard) {
            const staleCardId = cardMessageId;
            const resumedDs = result.ds;
            void (async () => {
              try {
                const reconciled = await reconcileResumedStreamingCard(
                  resumedDs,
                  staleCardId,
                  (cardJson, uuid) => sessionReply(rootId, cardJson, 'interactive', undefined, uuid ? { uuid } : undefined),
                );
                if (reconciled.status !== 'committed') return;
                if (resumeMsg) {
                  await deliverEphemeralOrReply(resumedDs, operatorOpenId, resumeMsg, 'text', () => sessionReply(rootId, resumeMsg));
                }
                // 日志措辞要反映是否真的发了文本回执：仅普通恢复且开关开启时 resumeMsg
                // 为 undefined（静默）；默认回执、新会话提醒、远端进度仍会发文本。
                const receiptSuffix = resumeMsg ? ' + text' : '';
                logger.info(
                  `[${targetSessionId.substring(0, 8)}] Resumed via card button `
                  + (reconciled.reposted
                    ? `(withdraw + repost streaming card${receiptSuffix})`
                    : `(withdraw card; streaming card disabled${receiptSuffix})`),
                );
              } catch (err) {
                logger.warn(`[${targetSessionId.substring(0, 8)}] resume card repost failed: ${err instanceof Error ? err.message : String(err)}`);
              }
            })();
            // Bare `return` (→ undefined) so the dispatcher's shaper emits a
            // genuine empty ACK `{}`. Returning `{}` here would instead be
            // truthy and get wrapped as `{card:{type:raw,data:{}}}` — an
            // in-place patch with an empty card body (invalid), racing the
            // background deleteMessage above. Matches every other empty-ACK in
            // this handler.
            return; // fast empty ACK; card work happens in background
          }
          if (resumeMsg) {
            await deliverEphemeralOrReply(result.ds, operatorOpenId, resumeMsg, 'text', () => sessionReply(rootId, resumeMsg));
          }
          logger.info(`[${targetSessionId.substring(0, 8)}] Resumed via card button`);
        } else if (result.error === 'not_found') {
          await sessionReply(rootId, t('card.action.resume_not_found', { short: targetSessionId.substring(0, 8) }, locDsResume));
        } else if (result.error === 'not_closed') {
          await sessionReply(rootId, t('card.action.resume_not_closed', undefined, locDsResume));
        } else if (result.error === 'anchor_occupied') {
          const detail = result.activeSessionId
            ? t('card.action.resume_anchor_holder', { short: result.activeSessionId.substring(0, 8) }, locDsResume)
            : '';
          await sessionReply(rootId, t('card.action.resume_anchor_occupied', { detail }, locDsResume));
        } else if (result.error === 'adopt_unsupported') {
          await sessionReply(rootId, t('card.action.resume_adopt_unsupported', undefined, locDsResume));
        } else if (result.error === 'deferred_unmaterialized') {
          await sessionReply(rootId, t('card.action.resume_deferred_unmaterialized', undefined, locDsResume));
        } else if (result.error === 'resume_cancelled') {
          await sessionReply(rootId, t('card.action.resume_cancelled', undefined, locDsResume));
        } else if (result.error === 'workspace_retired') {
          await sessionReply(rootId, t('card.action.resume_workspace_retired', undefined, locDsResume));
        } else if (result.error === 'legacy_tmates_retirement') {
          await sessionReply(rootId, `⚠️ ${legacyTMatesResidualClause()}`);
        } else if (result.error === 'codex_unarchive_failed') {
          await sessionReply(rootId, t('card.action.resume_codex_unarchive_failed', undefined, locDsResume));
        } else if (result.error === 'resume_start_failed') {
          await sessionReply(rootId, t('card.action.resume_start_failed', undefined, locDsResume));
        } else if (result.error === 'resume_reconciliation_required') {
          await sessionReply(rootId, t('card.action.resume_reconciliation_required', undefined, locDsResume));
        }
      }
    }

    if (actionType === 'disconnect' && ds) {
      const targetSessionId = ds.session.sessionId;
      const mutation = await tryWithBotTurnMutation(ds.larkAppId, SESSION_CLOSE_ADMISSION_TIMEOUT_MS, async () => {
        const current = [...activeSessions.values()].find(
          candidate => candidate.session.sessionId === targetSessionId,
        );
        if (!current) return 'missing' as const;
        try {
          const result = await closeWorkerPoolSession(targetSessionId);
          if (!result.ok) return 'refused' as const;
          return result.outcome === 'closed' ? 'closed' as const : 'residual' as const;
        } catch {
          return 'refused' as const;
        }
      });
      const locDs = localeForBot(ds.larkAppId);
      if (!mutation.acquired) return { toast: { type: 'warning', content: t('cmd.close.admission_busy', undefined, localeForBot(ds.larkAppId)) } };
      const disconnected = mutation.value;
      if (disconnected === 'missing') {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, localeForBot(larkAppId)) } };
      }
      if (disconnected === 'refused') {
        await sessionReply(rootId, t('cmd.detach.failed', undefined, locDs));
        return;
      }
      if (disconnected === 'residual') {
        await sessionReply(rootId, t('cmd.detach.residual', undefined, locDs));
        return;
      }
      await sessionReply(
        rootId,
        t(
          ds.session.sharedServer?.transport === 'agy-connect'
            ? 'cmd.detach.antigravity_shared_server_success'
            : ds.session.existingAppServerEndpoint
              ? 'cmd.detach.existing_app_server_success'
              : 'card.action.disconnected',
          undefined,
          locDs,
        ),
      );
      logger.info(`[${tag(ds)}] Disconnected (adopt) via card button`);
    }

    if (actionType === 'takeover' && ds && ds.adoptedFrom) {
      await sessionReply(rootId, t('card.action.takeover_retired', undefined, localeForBot(ds.larkAppId)));
      logger.info(`[${tag(ds)}] Legacy takeover action ignored (bridge era; historical card)`);
    }

    if (actionType === 'retry_last_task' && ds) {
      const locDs = localeForBot(ds.larkAppId);
      const cliInput = ds.lastCliInput;
      if (!cliInput) {
        await sessionReply(rootId, t('card.action.retry_last_task_missing', undefined, locDs));
        return;
      }
      if (!ds.usageLimit) {
        await sessionReply(rootId, t('card.action.retry_last_task_unavailable', undefined, locDs));
        return;
      }
      if (!ds.usageLimit.retryReady && ds.usageLimit.retryAtMs > Date.now()) {
        await sessionReply(rootId, t('card.action.retry_last_task_not_ready', { retryLabel: ds.usageLimit.retryLabel }, locDs));
        return;
      }

      const retryCodexAppInput = ds.lastCodexAppInput
        ? (({ clientUserMessageId: _priorMessageId, ...input }) => input)(ds.lastCodexAppInput)
        : undefined;
      if ((!ds.worker || ds.worker.killed) && hasProtectedSessionMutationOwnership(ds)) {
        await sessionReply(rootId, t('card.action.retry_last_task_unavailable', undefined, locDs));
        return;
      }
      const retryTurnId = `retry-${randomUUID()}`;
      const willUseLiveWorker = !!(ds.worker && !ds.worker.killed);
      const replayed = prepareHookEnvelopeForReplay({
        ds,
        content: cliInput,
        turnId: retryTurnId,
        hookEnvelope: ds.lastHookEnvelope ?? ds.session.lastHookEnvelope,
        willUseLiveWorker,
      });
      // The last turn's attachments are the canonical source for Qoder native
      // vision paths (rememberLastCliInput persists attachments, not the
      // derived top-level localImages). Carry them so sendWorkerInput's
      // localImagesForSession rebuilds image blocks on live and cold replays.
      // localImages-only follow-ups persist their own paths separately.
      const retryAttachments = ds.session.lastAttachments;
      const retryLocalImages = ds.session.lastLocalImages;
      const retryInput = {
        content: replayed.content,
        ...((ds.lastCliInputIsFollowUp ?? ds.session.lastCliInputIsFollowUp) ? { isFollowUp: true as const } : {}),
        ...(replayed.hookEnvelope ? { hookEnvelope: replayed.hookEnvelope } : {}),
        ...(retryCodexAppInput ? { codexAppInput: retryCodexAppInput } : {}),
        ...(retryAttachments?.length ? { attachments: structuredClone(retryAttachments) } : {}),
        ...(retryLocalImages?.length ? { localImages: [...retryLocalImages] } : {}),
      };
      const rollbackReplyRouting = inheritTurnReplyRouting(ds, ds.lastCliInputTurnId, retryTurnId);
      let accepted = false;
      try {
        if (willUseLiveWorker) accepted = sendWorkerInput(ds, retryInput, retryTurnId);
        else {
          accepted = forkManualTurn(ds, retryInput, retryTurnId, forkWorker);
        }
      } catch (err) {
        logger.warn(
          `[${tag(ds)}] retry_last_task failed before acceptance: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!accepted) {
        rollbackReplyRouting();
        sessionStore.updateSession(ds.session);
        await sessionReply(rootId, t('card.action.retry_last_task_unavailable', undefined, locDs));
        return;
      }
      rememberLastCliInput(ds, ds.lastUserPrompt ?? cliInput, retryInput, retryTurnId);
      // The retry is this session's latest turn now: retire the previous card's rows.
      noteReplyCardTurnStarted(ds, retryTurnId);
      // Only now consume the one-shot retry state and advertise working: live
      // IPC or the durable activation tail already owns the exact retry input.
      clearUsageLimitState(ds);
      ds.lastScreenStatus = 'working';
      advancePendingStreamingCardTurn(ds);
      ds.currentTurnTitle = (ds.lastUserPrompt || ds.currentTurnTitle || ds.session.title || getCliDisplayName(sessionCliId(ds))).substring(0, 50);
      ds.currentImageKey = undefined;
      persistStreamCardState(ds);

      let cardJson: string | undefined;
      if (ds.streamCardId && ds.streamCardId !== CARD_POSTING_SENTINEL && workerHasInitialized(ds)) {
        const readUrl = ownerDmCardTerminalUrlFor(ds, liveReadableTerminalUrlFor(ds));
        const cardTitle = resolveStreamingCardTitle(
          ds.session,
          ds.currentTurnTitle,
          getCliDisplayName(sessionCliId(ds)),
          {
            autoTitle: getBot(ds.larkAppId).config.streamingCardAutoTitle === true,
            topicRootId: resolveSharedTopicRootId(ds.session, ds.currentTurnId),
          },
        );
        cardJson = buildStreamingCard(
          streamingCardSession(ds),
          sessionAnchorId(ds),
          readUrl,
          cardTitle,
          '',
          'working',
          sessionCliId(ds),
          ds.displayMode ?? 'hidden',
          ds.streamCardNonce,
          streamingCardPresentationImageKey(ds),
          cardAdoptMode(ds),
          false,
          locDs,
          undefined,
          writableTerminalLinkFor(ds),
          isLocalCliOpenReady(ds, { cliId: sessionCliId(ds) }),
          getDaemonStreamingCardUsageSnapshot(ds, sessionCliId(ds)),
          sessionRuntimeDisplayName(ds),
          codexServiceTierBadge(sessionCliId(ds), ds.codexServiceTier),
          streamCardLabel(ds),
          dshRuntimeForSession(ds),
          resolveHiddenStreamingCardButtons(getBot(ds.larkAppId).config),
          false,
          substituteCardControlFor(ds),
          ds.keysPanelOpen === true,
          codexAppStopCardTarget(ds),
          resolveStreamingCardFoldedLayout(getBot(ds.larkAppId).config),
          undefined,
          clickedCardMoreActionsPinned(ds, cardMessageId),
          getBot(ds.larkAppId).config,
        );
        scheduleCardPatch(ds, cardJson);
      }
      logger.info(`[${tag(ds)}] Retrying last task after usage limit`);
      if (cardJson) {
        try { return JSON.parse(cardJson); } catch { /* fall through */ }
      }
      return;
    }

    // 失败卡的重试按钮。刻意不复用上面的 `retry_last_task`：那颗按钮的
    // `ds.usageLimit` 条件同时充当它的一次性安全阀（成功后 clearUsageLimitState
    // 消费掉，所以连点第二次自然失效）。失败场景没有那个状态，于是这里换成两道
    // 独立的门——注意**两道都不是一次性的**，`lastFailedTurn` 只写不删：
    //   - turnId pin：卡上的 turn_id 必须与当前记录的失败轮次逐字相同。它挡的是
    //     **历史卡片**——会话后来又失败过、记录被新的覆盖，旧卡就永久失效；同一
    //     张卡在记录没被覆盖前，pin 一直是满足的。
    //   - 10s cooldown（markRetryAttempt 盖 lastRetryAt）：挡的是**连点**。
    //     冷却过后同一张卡可以再次提交，这是刻意的（与 `/retry` 同款，
    //     failed-turn-retry.test 有用例钉住），因为一次重试也可能再失败。
    // 两道都 fail-closed：宁可让用户多发一条消息，也不重复提交可能带外部副作用
    // 的任务。
    // 自动恢复失败卡的「重试」：重新投递那一轮的原消息。刻意不在
    // SENSITIVE_CARD_ACTIONS 里——通用 canOperate 门会把原发起人（oncall 群里常是
    // talk-only 成员）挡在外面；权限门在 handleOrdinaryRecoveryRetryClick 里：
    // 原发起人（仍能和 bot 对话）或 bot 管理员，其余人一律拒绝。
    if (actionType === 'retry_recovery_turn') {
      if (!ds) {
        return {
          toast: {
            type: 'warning',
            content: t('card.action.retry_recovery_missing', undefined, localeForBot(larkAppId)),
          },
        };
      }
      if (isSessionTransferring(ds)) {
        return {
          toast: {
            type: 'warning',
            content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)),
          },
        };
      }
      const { handleOrdinaryRecoveryRetryClick } = await import('../../core/ordinary-recovery-retry.js');
      return handleOrdinaryRecoveryRetryClick(ds, {
        logicalTurnId: typeof value?.logical_turn_id === 'string' ? value.logical_turn_id : undefined,
        operatorOpenId,
        ...(data?.operator?.union_id ? { operatorUnionId: data.operator.union_id } : {}),
      });
    }

    if (['retry_turn', 'edit_failed_prompt', 'retry_edited_prompt'].includes(actionType) && ds) {
      const locDs = localeForBot(ds.larkAppId);
      if (isSessionTransferring(ds)) {
        return {
          toast: {
            type: 'warning',
            content: t('cmd.session.transfer_in_progress', undefined, locDs),
          },
        };
      }
      const failedTurn = ds.session.lastFailedTurn;
      if (!failedTurn) {
        return { toast: { type: 'warning', content: t('card.action.retry_turn_missing', undefined, locDs) } };
      }
      // 轮次校验：卡片只对它自己那一轮有效。会话后来又失败过、记录被新的覆盖，
      // 这张旧卡就永久失效。（「刚点过」不在这里挡，由下面的 cooldown 负责。）
      const clickedTurnId = value?.turn_id;
      if (!clickedTurnId || clickedTurnId !== failedTurn.turnId) {
        logger.info(
          `[${tag(ds)}] retry_turn from stale card (clicked=${clickedTurnId?.slice(0, 8) ?? 'none'} `
          + `current=${failedTurn.turnId.slice(0, 8)}) — refused`,
        );
        return { toast: { type: 'warning', content: t('card.action.retry_turn_stale', undefined, locDs) } };
      }
      const promptRecovery = sessionCliId(ds) === 'traex';
      const editing = actionType === 'retry_edited_prompt';
      if (promptRecovery && (ds.session.headless || ds.adoptedFrom || ds.initConfig?.adoptMode
        || isSharedAdoptSession(ds) || isRemoteBackendSession(ds) || hasProtectedSessionMutationOwnership(ds)
        || (ds.lastCliInputTurnId && ds.lastCliInputTurnId !== failedTurn.turnId)
        || !isLiveWorkerIdleOrLimited(ds) || !ds.worker || ds.worker.killed)) {
        return { toast: { type: 'warning', content: t('card.action.retry_turn_stale', undefined, locDs) } };
      }
      if (actionType !== 'retry_turn' && (!promptRecovery || !failedPromptCanRetry(failedTurn))) {
        return { toast: { type: 'warning', content: t('card.action.retry_turn_stale', undefined, locDs) } };
      }
      if (actionType === 'edit_failed_prompt') {
        const card = buildFailedPromptEditCard(failedTurn, { rootId: sessionAnchorId(ds), sessionId: ds.session.sessionId }, locDs);
        // Keep the original carrier: a principal-lane card is authorized by
        // this message's provenance. A new ephemeral message would lose it.
        return { card: { type: 'raw', data: JSON.parse(card) },
          toast: { type: 'success', content: locDs === 'en' ? 'Edit the saved prompt; nothing has been sent.' : '可编辑已保存的输入；尚未发送。' } };
      }
      let editedInput: ReturnType<typeof editFailedPrompt>;
      let editedText: string | undefined;
      if (editing) {
        const text = action?.form_value?.[FAILED_PROMPT_FIELD];
        const imageChoice = action?.form_value?.[FAILED_IMAGE_FIELD];
        const hasImages = failedTurn.attachments?.some(a => a.type === 'image');
        if (typeof text !== 'string' || !text.trim() || text.length > MAX_FAILED_PROMPT_CHARS
          || (hasImages && imageChoice !== 'keep' && imageChoice !== 'remove')) {
          return { toast: { type: 'warning', content: locDs === 'en' ? 'Enter a prompt and choose whether to keep the original image.' : '请输入文本并选择是否保留原图。' } };
        }
        editedText = text;
        editedInput = editFailedPrompt(failedTurn, text, imageChoice !== 'remove');
        if (!editedInput) return { toast: { type: 'warning', content: t('card.action.retry_turn_submit_failed', undefined, locDs) } };
      }
      const cooldownMs = retryCooldownRemaining(failedTurn);
      if (cooldownMs > 0) {
        return {
          toast: {
            type: 'warning',
            content: t('card.action.retry_turn_cooldown', { seconds: Math.ceil(cooldownMs / 1000) }, locDs),
          },
        };
      }
      // An input is already on its way to re-send this failed turn (its CLI
      // restart is still running): a retry now would run it twice.
      if (failedTurnRewindInFlight(ds, failedTurn.turnId)) {
        return { toast: { type: 'warning', content: t('card.action.retry_turn_in_flight', undefined, locDs) } };
      }
      if ((!ds.worker || ds.worker.killed) && hasProtectedSessionMutationOwnership(ds)) {
        return { toast: { type: 'warning', content: t('card.action.retry_turn_submit_failed', undefined, locDs) } };
      }
      // Strip clientUserMessageId to avoid dedup conflicts (same as /retry).
      const retryCodexAppInput = failedTurn.codexAppInput
        ? (({ clientUserMessageId: _prior, ...input }) => input)(failedTurn.codexAppInput)
        : undefined;
      // 提交什么由卡上的 mode 决定，而 mode 由渲染时的 retryOffer 决定，所以
      // 「卡上写的语义」与「实际发生的事」永远一致：
      //   resend   —— 输入证明没送达 CLI，零副作用，重发原话最干净可靠；
      //   continue —— 可能已执行一部分，原样重发会重复副作用，改发续跑指令
      //               （读现场 → 从 checkpoint 接着做 → 判断不了就交回人工）。
      // 旧卡片没有 mode 字段：按 continue 处理（fail-safe —— 宁可让模型先看
      // 现场，也不要在可能已执行过的轮次上闷头重发一遍）。
      const continueMode = !editing && (value?.mode !== 'resend' || (promptRecovery && !failedPromptCanRetry(failedTurn)));
      // 续跑不带原任务文本：这个 fork 走 resume（下面 ds.hasHistory），CLI 自己
      // 就能读到原任务和它已经做过的事，重复一遍纯属浪费 token。
      const submittedContent = continueMode
        ? buildTurnContinuePrompt()
        : failedTurn.cliInput;
      const retryTurnId = `retry-${randomUUID()}`;
      const willUseLiveWorker = !!(ds.worker && !ds.worker.killed);
      const replayed = editing ? undefined : prepareHookEnvelopeForReplay({
        ds,
        content: submittedContent,
        turnId: retryTurnId,
        hookEnvelope: failedTurn.hookEnvelope,
        willUseLiveWorker,
      });
      const retryInput = editedInput ?? {
        content: replayed?.content ?? submittedContent,
        ...(failedTurn.isFollowUp ? { isFollowUp: true as const } : {}),
        ...(replayed?.hookEnvelope ? { hookEnvelope: replayed.hookEnvelope } : {}),
        ...(!continueMode && failedTurn.attachments ? { attachments: structuredClone(failedTurn.attachments) } : {}),
        ...(!continueMode && failedTurn.localImages?.length ? { localImages: structuredClone(failedTurn.localImages) } : {}),
        ...(failedTurn.trustedCaller ? { trustedCaller: { ...failedTurn.trustedCaller } } : {}),
        // codexAppInput 描述的是「原样重发那条结构化输入」。续跑发的是一条新指令，
        // 带上旧 sidecar 会让 CLI 收到与正文不符的结构化载荷。
        ...(!continueMode && retryCodexAppInput ? { codexAppInput: retryCodexAppInput } : {}),
      };
      const rollbackReplyRouting = inheritTurnReplyRouting(ds, failedTurn.turnId, retryTurnId);
      let accepted = false;
      try {
        // A turn that failed without any output is cut first and its input
        // re-sent as it was — nothing ran, so there is nothing to continue
        // from (core/failed-turn-rewind.ts). Otherwise the mode above applies.
        if (willUseLiveWorker) accepted = sendWorkerInput(ds, retryInput, retryTurnId, {
          ...(failedTurn.trustedCaller ? { trustedCaller: { ...failedTurn.trustedCaller } } : {}),
          ...(!continueMode ? { failedTurnResendOf: failedTurn.turnId } : {}),
          ...(editing ? { failedTurnEditedInput: true } : {}),
        });
        else {
          accepted = forkManualTurn(ds, retryInput, retryTurnId, forkWorker);
        }
      } catch (err) {
        logger.warn(
          `[${tag(ds)}] retry_turn failed before acceptance: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!accepted) {
        rollbackReplyRouting();
        sessionStore.updateSession(ds.session);
        return { toast: { type: 'warning', content: t('card.action.retry_turn_submit_failed', undefined, locDs) } };
      }
      // Start the cooldown only after acceptance: a rejected click must not
      // burn it (same post-acceptance ordering as /retry and retry_last_task).
      const restoreTurnState = captureTurnStateBeforePurgeClick(ds);
      const receipt = markRetryAttempt(ds.session);
      if (promptRecovery && !continueMode) holdPurgeClickRollback(ds, retryTurnId, { ...(receipt ? { receipt } : {}), restoreTurnState });
      rememberLastCliInput(ds, editedText ?? failedTurn.userPrompt, retryInput, retryTurnId);
      // The retry is this session's latest turn now: retire the previous card's rows.
      noteReplyCardTurnStarted(ds, retryTurnId);
      sessionStore.updateSession(ds.session);
      ds.lastScreenStatus = 'working';
      advancePendingStreamingCardTurn(ds);
      ds.currentTurnTitle = (failedTurn.userPrompt || ds.currentTurnTitle || ds.session.title
        || getCliDisplayName(sessionCliId(ds))).substring(0, 50);
      ds.currentImageKey = undefined;
      persistStreamCardState(ds);
      logger.info(
        `[${tag(ds)}] retry_turn re-injected turn ${failedTurn.turnId.slice(0, 8)} `
        + `mode=${continueMode ? 'continue' : 'resend'} `
        + `(attempt #${ds.session.lastFailedTurn?.retryCount ?? 1})`,
      );
      return {
        toast: {
          type: 'success',
          content: t(
            continueMode ? 'card.action.continue_turn_success' : 'card.action.retry_turn_success',
            undefined,
            locDs,
          ),
        },
      };
    }

    if (actionType === 'purge_images_continue' && ds) {
      const toolImages = value?.image_kind === 'traex_tool_images';
      const locDs = localeForBot(ds.larkAppId);
      // Same gates as retry_turn, plus the /restart gate set: the worker action
      // rewrites the transcript and respawns --resume, which shared-adopt and
      // remote backends must never do.
      if (isSessionTransferring(ds)) {
        return {
          toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, locDs) },
        };
      }
      if (isSharedAdoptSession(ds) || isRemoteBackendSession(ds)) {
        return { toast: { type: 'warning', content: t('card.action.purge_images_unsupported', undefined, locDs) } };
      }
      if (sessionCliId(ds) !== (toolImages ? 'traex' : 'claude-code') || ds.session.headless
        || ds.adoptedFrom || ds.initConfig?.adoptMode) {
        return { toast: { type: 'warning', content: t('card.action.purge_images_unsupported', undefined, locDs) } };
      }
      if (hasProtectedSessionMutationOwnership(ds)) {
        return { toast: { type: 'warning', content: t('card.action.retry_turn_submit_failed', undefined, locDs) } };
      }
      const failedTurn = ds.session.lastFailedTurn;
      if (!failedTurn) {
        return { toast: { type: 'warning', content: t('card.action.retry_turn_missing', undefined, locDs) } };
      }
      if (toolImages && (failedTurn.errorCode !== 'traex_tool_image_upload_failed'
        || failedTurn.status !== 'failed'
        || (ds.lastCliInputTurnId && ds.lastCliInputTurnId !== failedTurn.turnId))) {
        return { toast: { type: 'warning', content: t('card.action.retry_turn_stale', undefined, locDs) } };
      }
      const clickedTurnId = value?.turn_id;
      if (!clickedTurnId || clickedTurnId !== failedTurn.turnId) {
        logger.info(
          `[${tag(ds)}] purge_images_continue from stale card (clicked=${clickedTurnId?.slice(0, 8) ?? 'none'} `
          + `current=${failedTurn.turnId.slice(0, 8)}) — refused`,
        );
        return { toast: { type: 'warning', content: t('card.action.retry_turn_stale', undefined, locDs) } };
      }
      const cooldownMs = retryCooldownRemaining(failedTurn);
      if (cooldownMs > 0) {
        return {
          toast: {
            type: 'warning',
            content: t('card.action.retry_turn_cooldown', { seconds: Math.ceil(cooldownMs / 1000) }, locDs),
          },
        };
      }
      const continueInput = { content: buildTurnContinuePrompt() + (toolImages
        ? '\n历史工具图片因上传失败已移除。先用文本与工作区状态检查已完成工作；图片服务恢复前不要再次调用返回图片的工具。若剩余任务必须读图，请明确说明阻碍，不要猜测图片内容或声称任务完成。'
        : '') };
      // Same turnId handling as retry_turn: never reuse failedTurn.turnId — that
      // om_ id is a committed ordinary turn the worker would dedupe before the
      // purge branch.
      const retryTurnId = `retry-${randomUUID()}`;
      const rollbackReplyRouting = inheritTurnReplyRouting(ds, failedTurn.turnId, retryTurnId);
      let accepted = false;
      try {
        // No live worker: nothing to purge-and-respawn. Reject rather than a
        // plain fork that would replay the poisoned transcript.
        if (ds.worker && !ds.worker.killed) {
          accepted = sendWorkerInput(ds, continueInput, retryTurnId, toolImages
            ? { purgeToolImages: true } : { purgeUndersizedImages: true });
        }
      } catch (err) {
        logger.warn(
          `[${tag(ds)}] purge_images_continue failed before acceptance: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!accepted) {
        rollbackReplyRouting();
        sessionStore.updateSession(ds.session);
        return { toast: { type: 'warning', content: t('card.action.retry_turn_submit_failed', undefined, locDs) } };
      }
      // The worker may still decline (or fail the purge after stopping the CLI)
      // and reject this turn; that rejection undoes the click.
      const restoreTurnState = captureTurnStateBeforePurgeClick(ds);
      const retryReceipt = markRetryAttempt(ds.session);
      holdPurgeClickRollback(ds, retryTurnId, { ...(retryReceipt ? { receipt: retryReceipt } : {}), restoreTurnState });
      rememberLastCliInput(ds, failedTurn.userPrompt, continueInput, retryTurnId);
      // The retry is this session's latest turn now: retire the previous card's rows.
      noteReplyCardTurnStarted(ds, retryTurnId);
      sessionStore.updateSession(ds.session);
      ds.lastScreenStatus = 'working';
      advancePendingStreamingCardTurn(ds);
      ds.currentTurnTitle = (failedTurn.userPrompt || ds.currentTurnTitle || ds.session.title
        || getCliDisplayName(sessionCliId(ds))).substring(0, 50);
      ds.currentImageKey = undefined;
      persistStreamCardState(ds);
      logger.info(
        `[${tag(ds)}] purge_images_continue accepted for turn ${failedTurn.turnId.slice(0, 8)} `
        + `(attempt #${ds.session.lastFailedTurn?.retryCount ?? 1})`,
      );
      return { toast: { type: 'success', content: t(toolImages ? 'card.action.purge_tool_images_started' : 'card.action.purge_images_started', undefined, locDs) } };
    }

    // Safe keys on the "CLI is stuck on a blocking page" card. Deliberately
    // NOT in SENSITIVE_CARD_ACTIONS: the turn initiator (often a talk-only
    // member) must be able to press the keys that only decline/skip; the gate
    // is decideStuckKeyClick (core/stuck-warning-card.ts). The key comes from
    // the catalog by (active page type, button index) — the card names none.
    if (actionType === 'stuck_key' && ds) {
      const locDs = localeForBot(ds.larkAppId);
      if (isSessionTransferring(ds)) {
        return {
          toast: {
            type: 'warning',
            content: t('cmd.session.transfer_in_progress', undefined, locDs),
          },
        };
      }
      const decision = decideStuckKeyClick({
        cardMessageId,
        activeCardId: ds.stuckWarningCardId,
        valueNonce: value?.nonce,
        activeNonce: ds.stuckWarningNonce,
        pageType: ds.stuckWarningPageType,
        rawIndex: value?.selected_index,
        operatorOpenId,
        initiatorOpenId: ds.stuckWarningInitiatorOpenId,
        // Global Dashboard switch, read live at click time: off = operators only.
        initiatorKeysEnabled: config.stuckCardInitiatorKeys !== false,
        operatorIsAdmin: () => canOperate(ds.larkAppId, ds.chatId, operatorOpenId),
        operatorCanTalk: () => canTalk(
          ds.larkAppId, ds.chatId, operatorOpenId, undefined, data?.operator?.union_id, ds.chatType,
        ),
      });
      if (decision.kind === 'drop') {
        logger.info(`[${tag(ds)}] stuck_key click dropped (${decision.reason}): card=${cardMessageId ?? 'none'} active=${ds.stuckWarningCardId ?? 'none'} nonce=${value?.nonce ?? 'none'}/${ds.stuckWarningNonce ?? 'none'} index=${value?.selected_index ?? 'none'}`);
        return;
      }
      if (decision.kind === 'deny') {
        logger.info(`[${tag(ds)}] stuck_key refused for ${operatorOpenId ?? 'unknown'} (index=${value?.selected_index})`);
        return { toast: { type: 'warning', content: t(decision.toastKey, undefined, locDs) } };
      }
      return pressStuckWarningKey(ds, decision.option, cardMessageId);
    }

    if (actionType === 'tui_keys' && ds) {
      if (isSessionTransferring(ds)) {
        return {
          toast: {
            type: 'warning',
            content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)),
          },
        };
      }
      // Fail-closed: only act on a currently-active card (either the
      // ScreenAnalyzer TUI prompt card or our stuck-warning card). A stale
      // click from a resolved/replaced card must NOT send any IPC to the
      // worker — the CLI may have moved on or recovered. PATCH is UI only,
      // not an authorization check.
      const isActiveTuiCard = !!ds.tuiPromptCardId && cardMessageId === ds.tuiPromptCardId;
      const isActiveStuckCard = !!ds.stuckWarningCardId && cardMessageId === ds.stuckWarningCardId;
      if (!isActiveTuiCard && !isActiveStuckCard) {
        logger.info(`[${tag(ds)}] tui_keys from stale card ${cardMessageId} — ignored (active tui=${ds.tuiPromptCardId ?? 'none'} stuck=${ds.stuckWarningCardId ?? 'none'})`);
        return;
      }
      // Stuck-warning card (only reached by operators here: `tui_keys` is
      // behind the canOperate card gate; the same card's `stuck_key` buttons
      // have their own gate). Derive the single allowed key from the page
      // type + selected index via the catalog the card was built from —
      // NEVER trust value.keys / value.is_final / option_type, which could be
      // tampered. A missing/malformed/out-of-range index resolves to nothing,
      // never to a default (index 0 is "trust" on the hook pages). Toggle
      // state belongs to the ScreenAnalyzer card only.
      if (isActiveStuckCard) {
        if ((value?.option_type ?? 'select') === 'toggle') {
          logger.info(`[${tag(ds)}] Ignored toggle from non-TUI card ${cardMessageId}`);
          return;
        }
        const option = stuckPageOptionAt(ds.stuckWarningPageType, value?.selected_index);
        if (!option) {
          logger.info(`[${tag(ds)}] Stuck-warning card click with invalid selected_index=${value?.selected_index ?? 'none'} for pageType=${ds.stuckWarningPageType ?? 'none'} — dropped`);
          return;
        }
        return pressStuckWarningKey(ds, option, cardMessageId);
      }

      let keys: string[] = [];
      try { keys = JSON.parse(value?.keys ?? '[]'); } catch { /* bad json */ }
      const isFinal = value?.is_final === '1';
      const optionType = value?.option_type ?? 'select';
      const selectedIndex = Number(value?.selected_index ?? 0);
      const selectedText = value?.selected_text ?? `Option ${selectedIndex + 1}`;
      if (ds.tuiPromptProcessing) {
        logger.info(`[${tag(ds)}] Duplicate TUI prompt card click — dropped (processing already in flight)`);
        return;
      }

      if (optionType === 'toggle') {
        // Toggle: only update card UI, do NOT send keys to terminal yet.
        // Keys will be sent in batch when confirm is clicked.
        if (!ds.tuiToggledIndices) ds.tuiToggledIndices = [];
        const idx = ds.tuiToggledIndices.indexOf(selectedIndex);
        if (idx >= 0) ds.tuiToggledIndices.splice(idx, 1);
        else ds.tuiToggledIndices.push(selectedIndex);
        logger.info(`[${tag(ds)}] TUI toggle (card only): option ${selectedIndex}, toggled: [${ds.tuiToggledIndices}]`);
        // PATCH card to update ☐/☑ state
        if (cardMessageId && ds.tuiPromptOptions) {
          const locDs = localeForBot(ds.larkAppId);
          const updatedCard = buildTuiPromptCard(
            sessionAnchorId(ds),
            ds.session.sessionId,
            ds.currentTurnTitle || t('card.action.tui_select_title', undefined, locDs),
            ds.tuiPromptOptions,
            true,
            ds.tuiToggledIndices,
            locDs,
          );
          updateMessage(ds.larkAppId, cardMessageId, updatedCard).catch(err =>
            logger.debug(`[${tag(ds)}] Failed to update TUI toggle card: ${err}`),
          );
          try { return JSON.parse(updatedCard); } catch { /* fall through */ }
        }
        return;
      }

      // For a normal TUI confirm: batch all toggled options' keys first.
      if (ds.worker) {
        const allKeys: string[] = [];
        let dispatchedKeys = false;
        if (ds.tuiToggledIndices?.length && ds.tuiPromptOptions) {
          // Send each toggled option's keys in sequence
          for (const ti of ds.tuiToggledIndices.sort((a, b) => a - b)) {
            const opt = ds.tuiPromptOptions[ti];
            if (opt?.keys?.length) {
              allKeys.push(...opt.keys);
            }
          }
        }
        // Then the action's own keys (confirm/select)
        allKeys.push(...keys);

        const resolveText = ds.tuiToggledIndices?.length
          ? ds.tuiToggledIndices.map(i => ds.tuiPromptOptions?.[i]?.text).filter(Boolean).join(', ')
          : selectedText;
        if (allKeys.length > 0) {
          if (isFinal) ds.tuiPromptProcessing = true;
          try {
            await sendWorkerIpc(ds.worker, {
              type: 'tui_keys',
              keys: allKeys,
              isFinal,
              rearmStuckDetector: false,
              cardMessageId,
              selectedText: resolveText || selectedText,
            } as DaemonToWorker);
            dispatchedKeys = true;
          } catch (err) {
            if (isFinal) ds.tuiPromptProcessing = false;
            logger.warn(`[${tag(ds)}] TUI key IPC delivery failed: ${err instanceof Error ? err.message : String(err)}`);
            return {
              toast: {
                type: 'warning',
                content: t('card.action.tui_ipc_failed', undefined, localeForBot(ds.larkAppId)),
              },
            };
          }
          logger.info(`[${tag(ds)}] TUI keys: [${allKeys.join(',')}] final=${isFinal} — "${selectedText}"`);
        }

        if (isFinal && dispatchedKeys) {
          const finalText = resolveText || selectedText;
          const locDs = localeForBot(ds.larkAppId);
          // Normal TUI prompt cards remain in processing until the worker
          // confirms backend delivery via tui_prompt_resolved. A worker/backend
          // rejection produces tui_prompt_submit_failed instead.
          publishAttentionPatch(ds);
          try { return JSON.parse(buildTuiPromptProcessingCard(finalText, locDs)); } catch { /* fall through */ }
        }
      }
    }

    if (actionType === 'tui_text_input' && ds) {
      if (isSessionTransferring(ds)) {
        return {
          toast: {
            type: 'warning',
            content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)),
          },
        };
      }
      const inputTextRaw = action?.form_value?.tui_custom_input;
      const inputText = typeof inputTextRaw === 'string' ? inputTextRaw : '';
      let inputKeys: string[] = [];
      try { inputKeys = JSON.parse(value?.input_keys ?? '[]'); } catch { /* bad json */ }
      const locDs = localeForBot(ds.larkAppId);
      const isActiveTuiCard = !!ds.tuiPromptCardId && cardMessageId === ds.tuiPromptCardId;
      if (!isActiveTuiCard) {
        logger.info(`[${tag(ds)}] tui_text_input from stale card ${cardMessageId} — ignored`);
        return;
      }
      if (ds.tuiPromptProcessing) {
        logger.info(`[${tag(ds)}] Duplicate TUI text input — dropped (processing already in flight)`);
        return;
      }
      if (!ds.worker || !inputText || inputKeys.length === 0) {
        logger.info(
          `[${tag(ds)}] TUI text input not dispatched ` +
          `(worker=${!!ds.worker}, text=${!!inputText}, keys=${inputKeys.length})`,
        );
        return {
          toast: {
            type: 'warning',
            content: t('card.action.tui_ipc_failed', undefined, locDs),
          },
        };
      }
      // Atomic IPC — worker handles keys + text in one flow to avoid race
      ds.tuiPromptProcessing = true;
      try {
        // Persist cancellation before input, while retaining the IPC callback
        // receipt that releases this card's processing claim on send failure.
        cancelDeploymentContinuation(ds.session,
          previous => sessionStore.updateDeploymentContinuation(ds.session, previous),
          deploymentContinuationAuthority(ds)?.turnId, true);
        await sendWorkerIpc(ds.worker, {
          type: 'tui_text_input',
          keys: inputKeys,
          text: inputText,
          cardMessageId,
        } as DaemonToWorker);
      } catch (err) {
        ds.tuiPromptProcessing = false;
        logger.warn(`[${tag(ds)}] TUI text IPC delivery failed: ${err instanceof Error ? err.message : String(err)}`);
        return {
          toast: {
            type: 'warning',
            content: t('card.action.tui_ipc_failed', undefined, locDs),
          },
        };
      }
      logger.info(`[${tag(ds)}] TUI text input: "${inputText}" (keys: ${JSON.stringify(inputKeys)})`);
      publishAttentionPatch(ds);
      try { return JSON.parse(buildTuiPromptProcessingCard(inputText, locDs)); } catch { /* fall through */ }
    }

    // Compatibility path for cards emitted before open_local_cli was introduced.
    // The opt-in/capability guard still applies so old cards cannot bypass the
    // default-off continuity protection. Clicks read the current mode: attach
    // mode uses exact backend attach with no fallback; resume mode uses the same
    // precise resume preflight and also fails closed when unsupported.
    if (actionType === 'open_local_terminal') {
      const locDs = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, locDs) } };
      }
      const blocked = guardLocalCliOpen(ds, locDs);
      if (blocked) return blocked;
      return launchLocalCli(ds, locDs);
    }

    if (actionType === 'get_write_link' && ds && operatorOpenId) {
      const effectiveCliId = sessionCliId(ds);
      const locDs = localeForBot(ds.larkAppId);
      const native = nativeSessionWebLink(ds);
      if (authorizedPersonalOwnerDmAction) {
        const turnId = ds.streamCardDisplayTarget?.turnId ?? ds.currentTurnId;
        // Strict SSO-only resolver: this legacy callback cannot fall back to a
        // bearer URL. It also needs the same session-level route witness as a
        // frozen card; otherwise reply "not ready" instead of issuing a link to
        // the proxy's NOT FOUND page. New owner-DM cards hide this entry when
        // either SSO or readiness is unavailable.
        const ssoUrl = readableTerminalUrlFor(ds)
          ? personalOwnerDmSsoTerminalUrl(ds, turnId)
          : undefined;
        if (ssoUrl) {
          const cardJson = JSON.stringify({
            config: { wide_screen_mode: true, update_multi: true },
            header: { template: 'blue', title: { tag: 'plain_text', content: t('card.btn.terminal', undefined, locDs) } },
            elements: [
              { tag: 'markdown', content: t('card.action.owner_terminal_link', undefined, locDs) },
              { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: t('card.btn.terminal', undefined, locDs) }, type: 'primary', url: ssoUrl }] },
            ],
          });
          await sessionReply(rootId, cardJson, 'interactive', undefined, { beforeWrite: () => {
            if (!authorizePersonalSubstituteOwnerDmCardAction(ds, {
              operatorOpenId, cardMessageId, sessionId: value?.session_id, cardNonce: value?.card_nonce,
            })) throw new Error('personal substitute owner terminal authorization changed');
          } });
          return { toast: { type: 'success', content: t('card.action.write_link_sent', undefined, locDs) } };
        }
        const unavailable = JSON.stringify({
          config: { wide_screen_mode: true },
          elements: [{ tag: 'markdown', content: t('card.action.terminal_not_ready', undefined, locDs) }],
        });
        await sessionReply(rootId, unavailable, 'interactive');
        return;
      }
      if (!native && !sessionSupportsWebTerminal(ds)) {
        // Old cards can retain a get_write_link callback and stale port/token
        // fields after the session is restored onto ZMX. This is a permanent
        // backend capability boundary, not a transient startup delay.
        const unsupportedCard = JSON.stringify({
          config: { wide_screen_mode: true },
          elements: [{ tag: 'markdown', content: t('card.action.terminal_unsupported', undefined, locDs) }],
        });
        await (authorizedPersonalOwnerDmAction
          ? sessionReply(rootId, unsupportedCard, 'interactive')
          : deliverEphemeralOrReply(ds, operatorOpenId, unsupportedCard, 'interactive', () => sessionReply(rootId, unsupportedCard, 'interactive')));
        return;
      }
      const writeUrl = privateTerminalCardUrl(ds, native);
      if (writeUrl) {
        const cardJson = buildSessionCard(
          ds.session.sessionId,
          sessionAnchorId(ds),
          writeUrl,
          ds.session.title || getCliDisplayName(effectiveCliId),
          effectiveCliId,
          true, // showManageButtons — write-link card includes restart & close
          cardAdoptMode(ds), // shared adopt — disconnect, never close the source conversation
          locDs,
          isLocalCliOpenReady(ds, { cliId: effectiveCliId }),
          sessionRuntimeDisplayName(ds),
          sessionCardSandboxMode(ds.session.sandbox, ds.reportedIdentityModel?.sandboxEngaged),
          ds.session.modelPin ? resolveSessionModelPinView(ds, getBot(ds.larkAppId).config) : undefined,
          sessionCloseBusyNow(ds),
          'private',
        );
        // 普通群发「仅自己可见」私密卡，话题群 / 单聊自动回退私聊 DM（两条通道都私密，
        // 不泄露写入 token）。fire-and-forget，保持卡片回调快速返回。
        if (authorizedPersonalOwnerDmAction) {
          void Promise.resolve(sendUserMessage(ds.larkAppId, operatorOpenId, cardJson, 'interactive')).catch(err =>
            logger.warn(`[${tag(ds)}] owner-DM write link delivery failed: ${err instanceof Error ? err.message : err}`));
        } else {
          void deliverWriteLinkCard(ds, operatorOpenId, cardJson);
        }
        // 乐观回执：投递是异步的（话题群要先 ephemeral 失败再 DM，两次往返 await 容易
        // 超过 2500ms 的 ACK 窗口而被丢弃），点完立即弹 toast，让用户知道链接已私密发出。
        return { toast: { type: 'success', content: t('card.action.write_link_sent', undefined, locDs) } };
      } else {
        // 普通群发「仅自己可见」私密卡；话题群 / 单聊不支持 ephemeral，回退为同样内容的
        // 卡片回复（而非纯文本），三种场景都渲染成卡片，行为不变。
        const notReadyCard = JSON.stringify({
          config: { wide_screen_mode: true },
          elements: [{ tag: 'markdown', content: t('card.action.terminal_not_ready', undefined, locDs) }],
        });
        await (authorizedPersonalOwnerDmAction
          ? sessionReply(rootId, notReadyCard, 'interactive')
          : deliverEphemeralOrReply(ds, operatorOpenId, notReadyCard, 'interactive', () => sessionReply(rootId, notReadyCard, 'interactive')));
      }
    }

    // Display toggle: hidden ↔ screenshot. 'toggle_stream' is the legacy alias
    // from pre-screenshot cards and is mapped to toggle_display semantics.
    if (actionType === 'toggle_display' || actionType === 'toggle_stream') {
      if (!ds) {
        // 同 close：会话已不在线时「显示 / 隐藏输出」静默无反应 → 给失败 toast（成功不弹）。
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, localeForBot(larkAppId)) } };
      }
      const clickedNonce: string | undefined = value?.card_nonce;
      const needsPatchContractMigration =
        value?.stream_card_version !== STREAMING_CARD_PATCH_VERSION;
      const isFrozenClick = Boolean(
        clickedNonce
        && ds.streamCardNonce
        && (clickedNonce !== ds.streamCardNonce || isStreamingCardParkedOrPending(ds)),
      );

      const requestedDisplayMode: DisplayMode | undefined =
        value?.target_display_mode === 'hidden' || value?.target_display_mode === 'screenshot'
          ? value.target_display_mode
          : undefined;
      const nextMode = (current: DisplayMode): DisplayMode =>
        requestedDisplayMode ?? (current === 'hidden' ? 'screenshot' : 'hidden');

      if (needsPatchContractMigration) {
        const legacyMessageId = cardMessageId
          ?? (ds.streamCardId !== CARD_POSTING_SENTINEL ? ds.streamCardId : undefined);
        if (!legacyMessageId || !claimLegacyStreamingCardMigration(legacyMessageId)) {
          return { toast: { type: 'info', content: t('toast.action_received_bg', undefined, localeForBot(ds.larkAppId)) } };
        }
        const current: DisplayMode = ds.displayMode ?? 'hidden';
        const next = nextMode(current);
        ds.displayMode = next;
        persistStreamCardState(ds);
        if (ds.worker || isSessionTransferring(ds)) {
          sendWorkerSessionInput(ds, { type: 'set_display_mode', mode: next });
        }
        logger.info(`[${tag(ds)}] Display mode → ${next} (legacy card migration)`);
        return {
          toast: {
            type: 'info',
            content: t('toast.action_received_bg', undefined, localeForBot(ds.larkAppId)),
          },
          afterAck: async () => {
            let migrated = false;
            try {
              migrated = await postFreshStreamingCard(
                ds,
                routeSessionReply,
                { retireMessageId: legacyMessageId },
              );
            } catch (err) {
              logger.warn(`[${tag(ds)}] Legacy streaming-card migration crashed: ${err instanceof Error ? err.message : String(err)}`);
            }
            if (!migrated) {
              // The old card did not change, so roll back the optimistic mode
              // only when no newer action has superseded it. A retry will then
              // request the same visible transition instead of toggling back.
              if (ds.displayMode === next) {
                ds.displayMode = current;
                persistStreamCardState(ds);
                if (ds.worker || isSessionTransferring(ds)) {
                  sendWorkerSessionInput(ds, { type: 'set_display_mode', mode: current });
                }
              }
              // A failed migration must remain retryable on the next click.
              legacyStreamingCardMigrationIds.delete(legacyMessageId);
              logger.warn(`[${tag(ds)}] Legacy streaming-card migration failed for ${legacyMessageId.substring(0, 12)}`);
            }
          },
        };
      }

      // ── Shared toggle plumbing (current + historical cards) ───────────────
      // Rendering only uses cached daemon state. Worker readiness decides
      // whether a FRESH frame can arrive on the current card, never whether
      // the clicked card may change or collapse.
      const locToggle = localeForBot(ds.larkAppId);
      const toggleBotCfg = getBot(ds.larkAppId).config;
      if (ds.session.status === 'closed'
        || !larkTransportEnabled({ chatId: ds.chatId, apiOnly: toggleBotCfg.apiOnly })) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, locToggle) } };
      }
      /** Flip + persist + tell the worker. Returns whether the worker IPC was
       * accepted (false: no worker, closed channel, or send threw) — a fresh
       * frame can only be promised when it was. */
      const applyToggleMode = (mode: DisplayMode): boolean => {
        ds.displayMode = mode;
        persistStreamCardState(ds);
        if (!ds.worker && !isSessionTransferring(ds)) return false;
        try {
          return sendWorkerSessionInput(ds, { type: 'set_display_mode', mode });
        } catch (err) {
          logger.warn(`[${tag(ds)}] set_display_mode IPC failed: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
      };
      /** Undo an optimistic flip that the clicked card will not reflect, so a
       * retry requests the same visible transition instead of toggling back. */
      const revertToggleMode = (from: DisplayMode, to: DisplayMode): void => {
        if (ds.displayMode === to) applyToggleMode(from);
      };
      const shortId = (id: string | undefined): string =>
        id ? (id === CARD_POSTING_SENTINEL ? 'posting' : id.substring(0, 12)) : 'none';
      const logToggle = (fields: {
        next: DisplayMode; path: string; restored?: boolean; unavailable?: boolean;
      }): void => {
        const nonceState = !clickedNonce ? 'absent'
          : !ds.streamCardNonce ? 'no-current'
            : clickedNonce === ds.streamCardNonce ? 'match' : 'mismatch';
        logger.info(
          `[${tag(ds)}] Display toggle → ${fields.next} session=${ds.session.sessionId.substring(0, 8)} `
          + `clicked=${shortId(cardMessageId)} current=${shortId(ds.streamCardId)} nonce=${nonceState} `
          + `workerReady=${workerHasInitialized(ds)} restored=${fields.restored === true} `
          + `unavailable=${fields.unavailable === true} path=${fields.path}`,
        );
      };
      const buildToggleCard = (
        mode: DisplayMode,
        opts: { canReceiveFreshFrame: boolean; serviceTierBadge: string | undefined; idleLabel: ReturnType<typeof streamCardLabel> },
      ): { cardJson: string; unavailable: boolean } => {
        const effectiveCliId = sessionCliId(ds);
        const readUrl = ownerDmCardTerminalUrlFor(ds, liveReadableTerminalUrlFor(ds));
        const turnTitle = resolveStreamingCardTitle(
          ds.session,
          ds.currentTurnTitle,
          getCliDisplayName(effectiveCliId),
          {
            autoTitle: getBot(ds.larkAppId).config.streamingCardAutoTitle === true,
            topicRootId: resolveSharedTopicRootId(ds.session, ds.currentTurnId),
          },
        );
        // Only a frame whose capturing turn may be shown here (silent /
        // managed / substitute sources are filtered out).
        const imageKey = displayableStreamingCardImageKey(ds);
        const unavailable = mode === 'screenshot' && !imageKey && !opts.canReceiveFreshFrame;
        const status = cachedStreamingCardStatus(ds);
        const cardJson = buildStreamingCard(
          streamingCardSession(ds),
          sessionAnchorId(ds),
          readUrl,
          turnTitle,
          ds.lastScreenContent || '',
          status,
          effectiveCliId,
          mode,
          ds.streamCardNonce,
          imageKey,
          cardAdoptMode(ds),
          false,
          locToggle,
          // The limit the status came from: cardUsageLimit keys on
          // lastScreenStatus, which a worker-less session may not have.
          status === 'limited' ? ds.usageLimit : undefined,
          writableTerminalLinkFor(ds),
          isLocalCliOpenReady(ds, { cliId: effectiveCliId }),
          getDaemonStreamingCardUsageSnapshot(ds, effectiveCliId),
          sessionRuntimeDisplayName(ds),
          opts.serviceTierBadge,
          opts.idleLabel,
          dshRuntimeForSession(ds),
          resolveHiddenStreamingCardButtons(getBot(ds.larkAppId).config),
          unavailable,
          substituteCardControlFor(ds),
          ds.keysPanelOpen === true,
          codexAppStopCardTarget(ds),
          resolveStreamingCardFoldedLayout(getBot(ds.larkAppId).config),
          undefined,
          // Historical/frozen clicked messages are repainted in place but are
          // not ds.streamCardId: omit the pin control (the helper also covers
          // the nonce-mismatch frozen case via the message identity check).
          clickedCardMoreActionsPinned(ds, cardMessageId),
          getBot(ds.larkAppId).config,
        );
        return { cardJson, unavailable };
      };
      /** Why the raw callback card may NOT be returned for `targetMessageId`,
       * or undefined when it may. pendingCardId is cleared before the PATCH
       * HTTP completes, so only the exact in-flight id can prove the callback
       * does not race the same message; an unknown target is refused. */
      const rawCallbackRefusal = (targetMessageId: string | undefined): { path: string; toast: { type: string; content: string } } | undefined => {
        if (isSessionTransferring(ds)) {
          return { path: 'refused-transfer', toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, locToggle) } };
        }
        if (ds.cardPatchInFlight
          && (!targetMessageId || !ds.cardPatchInFlightMessageId || ds.cardPatchInFlightMessageId === targetMessageId)) {
          return { path: 'refused-inflight', toast: { type: 'warning', content: t('toast.card_update_busy_retry', undefined, locToggle) } };
        }
        return undefined;
      };

      if (isFrozenClick) {
        // Historical card — toggle using cached state
        if (!ds.frozenCards) ds.frozenCards = loadFrozenCards(ds.session.sessionId);
        const frozen = ds.frozenCards.get(clickedNonce!);
        if (!frozen) {
          // The clicked card can predate the frozen-card cache for the current
          // active session (e.g. a stale Worker card whose session_id/card_nonce
          // came from a now-closed session). Migrate the visible card to the
          // current root session/CLI instead of leaving stale terminal URL/chrome.
          // This only repaints the CLICKED message: it is never written back as
          // the current streamCardId (a stale card can carry any nonce).
          const effectiveCliId = sessionCliId(ds);
          const cur: DisplayMode = ds.displayMode ?? 'hidden';
          const next = nextMode(cur);
          const refusal = rawCallbackRefusal(cardMessageId);
          if (refusal) {
            logToggle({ next, path: `unknown-frozen:${refusal.path}` });
            return { toast: refusal.toast };
          }
          applyToggleMode(next);
          const { cardJson, unavailable } = buildToggleCard(next, {
            // Fresh frames only ever target the current card.
            canReceiveFreshFrame: false,
            serviceTierBadge: codexServiceTierBadge(effectiveCliId, ds.codexServiceTier),
            idleLabel: cachedStreamCardLabel(ds),
          });
          // Callback-only: an extra updateMessage here is an unqueued second
          // channel to the same message — a delayed PATCH from this click
          // could land after the next click's callback and undo it.
          logToggle({ next, path: 'unknown-frozen:callback', unavailable });
          logger.info(`[${tag(ds)}] Migrated unknown frozen card to ${next} (legacy nonce=${clickedNonce})`);
          try { return JSON.parse(cardJson); } catch { /* fall through */ }
          return;
        }
        // Self-heal known historical cards by migrating the clicked card to the
        // current live session/CLI instead of rebuilding from cached frozen
        // title/content/imageKey. The cache may have been persisted while this
        // thread was bound to a different CLI (or before cli_id existed), and
        // reusing its imageKey is exactly what makes a second click snap back to
        // an old Claude Code screenshot.
        const cur: DisplayMode = ds.displayMode ?? frozenDisplayMode(frozen);
        const next = nextMode(cur);
        const refusal = rawCallbackRefusal(frozen.messageId);
        if (refusal) {
          logToggle({ next, path: `frozen:${refusal.path}` });
          return { toast: refusal.toast };
        }
        applyToggleMode(next);
        const effectiveCliId = sessionCliId(ds);
        const { cardJson, unavailable } = buildToggleCard(next, {
          canReceiveFreshFrame: false,
          serviceTierBadge: effectiveCliId === 'codex' ? frozen.codexServiceTierBadge : undefined,
          idleLabel: frozenIdleLabel(frozen),
        });
        // Callback-only (single channel): see the unknown-frozen branch above.
        ds.frozenCards.delete(clickedNonce!);
        saveFrozenCards(ds.session.sessionId, ds.frozenCards);
        logToggle({ next, path: 'frozen:callback', unavailable });
        logger.info(`[${tag(ds)}] Migrated frozen card to current ${next} (legacy nonce=${clickedNonce})`);
        try { return JSON.parse(cardJson); } catch { /* fall through */ }
        return;
      }

      // Current (latest) card — change displayMode + tell worker
      const effectiveCliId = sessionCliId(ds);
      const cur: DisplayMode = ds.displayMode ?? 'hidden';
      const next = nextMode(cur);
      const displayModeIpcDelivered = applyToggleMode(next);
      // A missing runtime card id may be re-bound to the clicked message ONLY
      // with the independent publication proof (exact messageId + nonce +
      // session/root/route + turn generation). Matching nonce alone is not
      // proof: an old card that self-healed carries the current nonce.
      let restored = false;
      if (!ds.streamCardId && cardMessageId) {
        restored = restoreStreamingCardIdentityFromProof(ds, {
          messageId: cardMessageId,
          clickedNonce,
          actionSessionId: typeof value?.session_id === 'string' ? value.session_id : undefined,
          actionRootId: typeof value?.root_id === 'string' ? value.root_id : undefined,
        });
      }
      const isCurrentTarget = Boolean(
        ds.streamCardId
        && ds.streamCardId !== CARD_POSTING_SENTINEL
        && !isStreamingCardParkedOrPending(ds)
        && (!cardMessageId || cardMessageId === ds.streamCardId),
      );
      const { cardJson, unavailable } = buildToggleCard(next, {
        canReceiveFreshFrame: isCurrentTarget && displayModeIpcDelivered && canExpectFreshStreamingScreenshot(ds),
        serviceTierBadge: codexServiceTierBadge(effectiveCliId, ds.codexServiceTier),
        idleLabel: cachedStreamCardLabel(ds),
      });
      if (isCurrentTarget
        && scheduleCardPatch(ds, cardJson, undefined, { userInitiated: true })) {
        // The queue accepted this update. Returning the same card here would
        // make Lark apply a second, synchronous update outside that queue; an
        // older in-flight PATCH could then land after it and restore stale state.
        logToggle({ next, path: 'queue', restored, unavailable });
        return {
          toast: {
            type: 'info',
            content: t('toast.action_received_bg', undefined, locToggle),
          },
        };
      }
      // The queue declined (live card disabled for this turn, no provable
      // current card, or a historical message that shares the nonce). Carry
      // the rebuilt card in the callback so the CLICKED card still updates —
      // unless that would race an in-flight PATCH to the same message.
      const rawTarget = cardMessageId ?? (isCurrentTarget ? ds.streamCardId : undefined);
      const refusal = rawCallbackRefusal(rawTarget);
      if (refusal) {
        revertToggleMode(cur, next);
        logToggle({ next, path: refusal.path, restored });
        return { toast: refusal.toast };
      }
      logToggle({ next, path: 'callback', restored, unavailable });
      try { return JSON.parse(cardJson); } catch { /* fall through */ }
      return;
    }

    if (actionType === 'set_codex_app_follow_up_mode') {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      const desired = value?.desired;
      const revision: unknown = value?.revision;
      const state = ds ? codexAppFollowUpModeState(ds) : undefined;
      if (!ds || !larkAppId || ds.larkAppId !== larkAppId || !operatorOpenId || !state
        || ds.session.status !== 'active' || isSessionTransferring(ds) || isStreamingCardParkedOrPending(ds)
        || !cardMessageId?.startsWith('om_') || cardMessageId !== ds.streamCardId
        || !ds.streamCardNonce || value.card_nonce !== ds.streamCardNonce
        || value.session_id !== ds.session.sessionId || (desired !== 'steer' && desired !== 'queue')
        || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
        return { toast: { type: 'warning', content: t('card.follow_up.unavailable', undefined, loc) } };
      }
      if (state.groupLocked) return { toast: { type: 'warning', content: t('card.follow_up.group_locked', undefined, loc) } };
      let result;
      try { result = sessionStore.setCodexAppFollowUpMode(ds.session, desired, revision); }
      catch {
        return { toast: { type: 'warning', content: t('card.follow_up.save_failed', undefined, loc) } };
      }
      scheduleCardPatch(ds, buildStreamingCardJson(ds), undefined, { userInitiated: true });
      if (result === 'stale') return { toast: { type: 'warning', content: t('card.follow_up.stale', undefined, loc) } };
      return { toast: { type: 'success', content: t(`card.follow_up.saved_${desired}`, undefined, loc) } };
    }

    // Native header clicks are local to each viewer. Only this explicit
    // operator action changes the default shared by future card refreshes.
    if (actionType === 'pin_more_actions') {
      const loc = localeForBot(larkAppId);
      if (!ds || coordinationModeIsPrimary() || ds.session.status !== 'active'
        || !resolveStreamingCardFoldedLayout(getBot(ds.larkAppId).config)
        || !larkTransportEnabled({ chatId: ds.chatId, apiOnly: getBot(ds.larkAppId).config.apiOnly })
        || isSessionTransferring(ds) || !ds.streamCardId || ds.streamCardId === CARD_POSTING_SENTINEL || isStreamingCardParkedOrPending(ds)
        || cardMessageId !== ds.streamCardId || !ds.streamCardNonce || value?.card_nonce !== ds.streamCardNonce
        || value.session_id !== ds.session.sessionId || (value.desired !== 'open' && value.desired !== 'closed')) {
        return { toast: { type: 'warning', content: t('card.action.more_panel_unavailable', undefined, loc) } };
      }
      const pinned = value.desired === 'open';
      if ((ds.session.streamMoreActionsPinned === true) !== pinned) {
        const previous = ds.session.streamMoreActionsPinned;
        ds.session.streamMoreActionsPinned = pinned;
        try { sessionStore.updateSession(ds.session); }
        catch {
          if (previous === undefined) delete ds.session.streamMoreActionsPinned;
          else ds.session.streamMoreActionsPinned = previous;
          return { toast: { type: 'warning', content: t('card.action.more_panel_save_failed', undefined, loc) } };
        }
      }
      const card = buildStreamingCardJson(ds);
      if (scheduleCardPatch(ds, card, undefined, { userInitiated: true })) {
        return { toast: { type: 'info', content: t('toast.action_received_bg', undefined, loc) } };
      }
      return { toast: { type: 'info', content: t('card.action.more_panel_saved', undefined, loc) } };
    }

    // Terminal-key grid expand/collapse. Pure daemon render state — no worker
    // IPC, unlike display toggles: apply the state the clicked card asked for,
    // persist it, then PATCH the live card through the same serialized queue.
    // Clicks on historical cards (message id / nonce mismatch) change nothing
    // and say so.
    if (actionType === 'toggle_keys_panel') {
      if (coordinationModeIsPrimary()) {
        return { toast: { type: 'warning', content: t('card.action.primary_keys_unavailable', undefined, localeForBot(larkAppId)) } };
      }
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, localeForBot(larkAppId)) } };
      }
      const locKeys = localeForBot(ds.larkAppId);
      if (ds.session.status === 'closed'
        || !larkTransportEnabled({ chatId: ds.chatId, apiOnly: getBot(ds.larkAppId).config.apiOnly })) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, locKeys) } };
      }
      if (!ds.streamCardId
        || ds.streamCardId === CARD_POSTING_SENTINEL
        || isStreamingCardParkedOrPending(ds)
        || cardMessageId !== ds.streamCardId
        || value?.card_nonce !== ds.streamCardNonce) {
        return { toast: { type: 'warning', content: t('card.action.keys_panel_stale', undefined, locKeys) } };
      }
      ds.keysPanelOpen = value?.desired === 'open' ? true
        : value?.desired === 'closed' ? false
          : !ds.keysPanelOpen;
      persistStreamCardState(ds);
      const cardJson = buildStreamingCardJson(ds);
      if (scheduleCardPatch(ds, cardJson, undefined, { userInitiated: true })) {
        return { toast: { type: 'info', content: t('toast.action_received_bg', undefined, locKeys) } };
      }
      try { return JSON.parse(cardJson); } catch { return; }
    }

    // Export current terminal text as a thread reply. One-shot action — the
    // card body itself stays in screenshot mode. For frozen cards, export
    // from the cached frozen content; for the live card, use ds.lastScreenContent.
    if (actionType === 'export_text' && ds) {
      const clickedNonce: string | undefined = value?.card_nonce;
      const isFrozenClick = clickedNonce && ds.streamCardNonce && clickedNonce !== ds.streamCardNonce;
      let content = '';
      if (isFrozenClick) {
        if (!ds.frozenCards) ds.frozenCards = loadFrozenCards(ds.session.sessionId);
        content = ds.frozenCards.get(clickedNonce!)?.content ?? '';
      } else {
        content = ds.lastScreenContent ?? '';
      }
      const locDs = localeForBot(ds.larkAppId);
      const body = content.trim() ? truncateContent(content, locDs) : t('card.action.no_output', undefined, locDs);
      await routeSessionReply(sessionAnchorId(ds), body);
      logger.info(`[${tag(ds)}] Exported terminal text (${body.length} chars)`);
      return;
    }

    // Manual screenshot refresh — force immediate capture bypassing 10s interval + hash dedup.
    if (actionType === 'refresh_screenshot' && ds) {
      if (ds.worker || isSessionTransferring(ds)) {
        sendWorkerSessionInput(ds, { type: 'refresh_screen' });
        logger.info(`[${tag(ds)}] Manual screenshot refresh`);
      }
      // Return the current card JSON so Feishu doesn't revert the displayed
      // image to the originally-POSTed initial frame while waiting for the
      // fresh screenshot PATCH (~1s).
      if (ds.streamCardId && ds.streamCardId !== CARD_POSTING_SENTINEL && workerHasInitialized(ds)) {
        const effectiveCliId = sessionCliId(ds);
        const readUrl = ownerDmCardTerminalUrlFor(ds, liveReadableTerminalUrlFor(ds));
        const turnTitle = resolveStreamingCardTitle(
          ds.session,
          ds.currentTurnTitle,
          getCliDisplayName(effectiveCliId),
          {
            autoTitle: getBot(ds.larkAppId).config.streamingCardAutoTitle === true,
            topicRootId: resolveSharedTopicRootId(ds.session, ds.currentTurnId),
          },
        );
        // workerHasInitialized() also passes for a restored session that kept
        // its Web Terminal port, so the status cannot assume a running CLI.
        const status = cachedStreamingCardStatus(ds);
        const cardJson = buildStreamingCard(
          streamingCardSession(ds),
          sessionAnchorId(ds),
          readUrl,
          turnTitle,
          ds.lastScreenContent || '',
          status,
          effectiveCliId,
          ds.displayMode ?? 'screenshot',
          ds.streamCardNonce,
          streamingCardPresentationImageKey(ds),
          cardAdoptMode(ds),
          false,
          localeForBot(ds.larkAppId),
          status === 'limited' ? ds.usageLimit : undefined,
          writableTerminalLinkFor(ds),
          isLocalCliOpenReady(ds, { cliId: effectiveCliId }),
          getDaemonStreamingCardUsageSnapshot(ds, effectiveCliId),
          sessionRuntimeDisplayName(ds),
          codexServiceTierBadge(effectiveCliId, ds.codexServiceTier),
          cachedStreamCardLabel(ds),
          dshRuntimeForSession(ds),
          resolveHiddenStreamingCardButtons(getBot(ds.larkAppId).config),
          false,
          substituteCardControlFor(ds),
          ds.keysPanelOpen === true,
          codexAppStopCardTarget(ds),
          resolveStreamingCardFoldedLayout(getBot(ds.larkAppId).config),
          undefined,
          clickedCardMoreActionsPinned(ds, cardMessageId),
          getBot(ds.larkAppId).config,
        );
        if (cardMessageId && cardMessageId !== ds.streamCardId) {
          updateMessage(ds.larkAppId, cardMessageId, cardJson).catch(err =>
            logger.debug(`[${tag(ds)}] Failed to migrate clicked legacy card: ${err}`),
          );
        }
        try { return JSON.parse(cardJson); } catch { /* fall through */ }
      }
      return;
    }

    // Stop preserves the session. App Runner requires a captured native turn;
    // terminal adapters keep their existing Ctrl+C path.
    if (actionType === 'stop_turn') {
      const locDs = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, locDs) } };
      }
      if (ds.session.pendingForkSession && sessionCliId(ds) === 'antigravity') {
        return { toast: { type: 'warning', content: t('cmd.stop.fork_pending', undefined, locDs) } };
      }
      if (isSessionTransferring(ds)) {
        return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, locDs) } };
      }
      // The experimental RPC input mode still has no card interrupt path.
      if (sessionCliId(ds) !== 'codex-app' && ds.initConfig?.codexRpcInput === true) {
        return { toast: { type: 'warning', content: t('card.action.stop_unsupported', undefined, locDs) } };
      }
      const replyKey = typeof value.reply_card_turn_id === 'string' ? replyCardKey(ds, value.reply_card_turn_id,
        typeof value.reply_card_attempt === 'number' ? value.reply_card_attempt : undefined) : undefined;
      const staleTurn = () => ({ toast: { type: 'warning', content: t('cmd.stop.app_stale_turn', undefined, locDs) } });
      const settleCancelledPreparationCard = async (turnId: string | undefined): Promise<void> => {
        if (!turnId) return;
        try {
          const { settleTurnReplyPreparationStage } = await import('../../core/turn-reply-card.js');
          await settleTurnReplyPreparationStage(
            ds,
            turnId,
            sessionAnchorId(ds),
            t('cmd.stop.stopped', undefined, locDs),
            { phase: 'cancelled', existingOnly: true },
          );
        } catch { /* best-effort card settle */ }
      };
      const preCancelledOpening = consumePreAdmissionCardStop(ds, input);
      if (preCancelledOpening.matched) {
        if (!preCancelledOpening.committed) {
          if (!ds.pendingRepo || (ds.worker && !ds.worker.killed)) {
            return staleTurn();
          }
          const res = commitPendingOpeningCancellation(
            ds,
            preCancelledOpening.turnId ? { expectedTurnId: preCancelledOpening.turnId } : undefined,
          );
          if (!res.cancelled) {
            return { toast: { type: 'warning', content: t('cmd.stop.unknown', undefined, locDs) } };
          }
        }
        await settleCancelledPreparationCard(preCancelledOpening.turnId ?? replyKey?.turnId);
        return { toast: { type: 'success', content: t('cmd.stop.stopped', undefined, locDs) } };
      }
      if (!ds.worker || ds.worker.killed) {
        const effectiveCliId = sessionCliId(ds);
        const isRemoteRunner = (ds.initConfig?.backendType ?? ds.session.backendType) === 'remote-runner'
          || effectiveCliId === 'remote-runner';
        if (replyKey && ds.pendingRepo && (ds.worktreeCreating || ds.pendingRepoCommitInFlight)) {
          const record = new TurnReplyCardStore(config.session.dataDir).read(replyKey);
          if (!record || record.messageId !== cardMessageId || replyCardIsTerminal(record) || record.finalDelivered) {
            return staleTurn();
          }
          if (isPendingOpeningStopEligible(ds, {
            effectiveCliId,
            isRemoteRunner,
            isRemoteCli: isRemoteCliId(effectiveCliId),
            isRemoteBackend: isRemoteBackendSession(ds),
            isSessionTransferring: false,
            turnId: replyKey.turnId,
            requireExactTurnId: true,
          })) {
            const res = commitPendingOpeningCancellation(ds, { expectedTurnId: replyKey.turnId });
            if (!res.cancelled) {
              return { toast: { type: 'warning', content: t('cmd.stop.unknown', undefined, locDs) } };
            }
            await settleCancelledPreparationCard(replyKey.turnId);
            return { toast: { type: 'success', content: t('cmd.stop.stopped', undefined, locDs) } };
          }
          return staleTurn();
        }
        return { toast: { type: 'warning', content: t('card.action.stop_no_worker', undefined, locDs) } };
      }
      const record = replyKey && new TurnReplyCardStore(config.session.dataDir).read(replyKey);
      if (replyKey && (!record || record.messageId !== cardMessageId || replyCardIsTerminal(record) || record.finalDelivered)) {
        return staleTurn();
      }
      if (sessionCliId(ds) === 'codex-app') {
        const target = ds.codexAppInterruptTarget;
        const streamTarget = codexAppStopCardTarget(ds);
        if (!target || (replyKey
          ? target.replyTurnId !== replyKey.turnId || target.dispatchAttempt !== replyKey.dispatchAttempt
          : !cardMessageId || cardMessageId !== ds.streamCardId || value.card_nonce !== ds.streamCardNonce
            || !streamTarget || value.codex_app_stop_target !== streamTarget)) return staleTurn();
        const status = await interruptCodexAppTurn(ds, target);
        const content = t(`cmd.stop.app_${status}`, undefined, locDs);
        return {
          toast: { type: status === 'delivered' ? 'success' : 'warning', content },
          afterAck: async (timedOut?: boolean) => {
            if (timedOut && operatorOpenId) await sendUserMessage(ds.larkAppId, operatorOpenId, content, 'text');
          },
        };
      }
      if (replyKey && sessionCliId(ds) === 'remote-runner') {
        if (ds.replyCardRunningTurnId !== replyKey.turnId) return staleTurn();
        if (!remoteReplyCardCanStop(ds)) {
          return { toast: { type: 'warning', content: t('card.action.stop_unsupported', undefined, locDs) } };
        }
        // A sent Ctrl-C can race normal completion. Let the provider terminal
        // decide the card phase, as /stop does, instead of predicting cancellation.
        const stopped = await stopActiveWorkerTurn(ds, 15_000, Date.now(), {
          turnId: replyKey.turnId, dispatchAttempt: replyKey.dispatchAttempt,
        });
        const content = stopped.outcome === 'unconfirmed'
          ? t('cmd.stop.unconfirmed', { seconds: 15 }, locDs)
          : t(`cmd.stop.${stopped.outcome}`, undefined, locDs);
        return {
          toast: { type: stopped.outcome === 'stopped' ? 'success' : 'warning', content },
          afterAck: async (timedOut?: boolean) => {
            if (timedOut && operatorOpenId) await sendUserMessage(ds.larkAppId, operatorOpenId, content, 'text');
          },
        };
      }
      const compactStopTurnId = replyKey?.turnId ?? ds.currentTurnId;
      if (ds.currentTurnTitle === '/compact' && compactStopTurnId && compactStopTurnId === ds.currentTurnId) {
        // A wake can still hold /compact before its first PTY write. Ctrl+C
        // alone does not cancel that queue: retire this exact turn first.
        const stopWorker = ds.worker;
        const cancelled = await cancelQueuedWorkerTurn(ds, compactStopTurnId, 1_000);
        if (ds.worker !== stopWorker || ds.currentTurnId !== compactStopTurnId
          || ds.session.status === 'closed' || isSessionTransferring(ds)) return staleTurn();
        if (cancelled === 'timeout' || cancelled === 'delivery_failed' || cancelled === 'no_worker') {
          return { toast: { type: 'warning', content: t('card.action.compact_stop_cancel_failed', undefined, locDs) } };
        }
      }
      if (replyKey) {
        const key = replyKey;
        if (ds.replyCardRunningTurnId !== key.turnId) return staleTurn();
        sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc', stopTurnId: key.turnId });
        void updateTurnReplyCard(ds, key.turnId, { kind: 'phase', phase: 'stopping' },
          (body, type, uuid, beforeWrite) => routeSessionReply(sessionAnchorId(ds), body, type, ds.larkAppId, key.turnId, { uuid, beforeWrite }),
          { dispatchAttempt: key.dispatchAttempt }).catch(error => logger.warn(`[reply-card] stop display: ${error.message}`));
        if (stopWaitsForStart(ds)) return { toast: { type: 'info', content: t('cmd.stop.waiting', undefined, locDs) } };
        return { toast: { type: 'success', content: t('card.action.stop_sent', { cliName: sessionCliDisplayName(ds) }, locDs) } };
      }
      sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' });
      if (stopWaitsForStart(ds)) return { toast: { type: 'info', content: t('cmd.stop.waiting', undefined, locDs) } };
      logger.info(`[${tag(ds)}] stop_turn: ^C sent (session kept alive)`);
      // 重渲染为 'interrupted' transient 状态——与 term_action 重渲染完全同款模式，
      // 唯一差异是 status 参数传 'interrupted' 而非 ds.lastScreenStatus。
      if (ds.streamCardId && ds.streamCardId !== CARD_POSTING_SENTINEL && workerHasInitialized(ds)) {
        const effectiveCliId = sessionCliId(ds);
        const readUrl = ownerDmCardTerminalUrlFor(ds, liveReadableTerminalUrlFor(ds));
        const turnTitle = resolveStreamingCardTitle(
          ds.session,
          ds.currentTurnTitle,
          getCliDisplayName(effectiveCliId),
          {
            autoTitle: getBot(ds.larkAppId).config.streamingCardAutoTitle === true,
            topicRootId: resolveSharedTopicRootId(ds.session, ds.currentTurnId),
          },
        );
        const cardJson = buildStreamingCard(
          streamingCardSession(ds),
          sessionAnchorId(ds),
          readUrl,
          turnTitle,
          ds.lastScreenContent || '',
          'interrupted',
          effectiveCliId,
          ds.displayMode ?? 'screenshot',
          ds.streamCardNonce,
          ds.currentImageKey,
          cardAdoptMode(ds),
          false,
          localeForBot(ds.larkAppId),
          cardUsageLimit(ds),
          writableTerminalLinkFor(ds),
          isLocalCliOpenReady(ds, { cliId: effectiveCliId }),
          getDaemonStreamingCardUsageSnapshot(ds, effectiveCliId),
          sessionRuntimeDisplayName(ds),
          codexServiceTierBadge(effectiveCliId, ds.codexServiceTier),
          streamCardLabel(ds),
          dshRuntimeForSession(ds),
          resolveHiddenStreamingCardButtons(getBot(ds.larkAppId).config),
          false,
          substituteCardControlFor(ds),
          ds.keysPanelOpen === true,
          codexAppStopCardTarget(ds),
          resolveStreamingCardFoldedLayout(getBot(ds.larkAppId).config),
          undefined,
          clickedCardMoreActionsPinned(ds, cardMessageId),
          getBot(ds.larkAppId).config,
        );
        return {
          toast: { type: 'success', content: t('card.action.stop_sent', { cliName: sessionCliDisplayName(ds) }, locDs) },
          card: { type: 'raw' as const, data: JSON.parse(cardJson) },
        };
      }
      return { toast: { type: 'success', content: t('card.action.stop_sent', { cliName: sessionCliDisplayName(ds) }, locDs) } };
    }

    // 「🗜️ 压缩」：等价于用户在话题里发 /compact——通过 deps.deliverPassthroughCommand
    // 复用 daemon 的 deliverPassthroughToExistingSession（raw_input 透传，含完整 turn
    // 绑定/卡片冻结/turn-starting 逻辑），不新造压缩逻辑。daemon 未接线时走 unsupported
    // toast 兜底。与 daemon passthrough 路径一致，不用 withBotTurnMutation
    // （deliverPassthroughToExistingSession 内部自己管 turn 绑定）。
    if (actionType === 'compact_session') {
      const locDs = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.action.session_gone', undefined, locDs) } };
      }
      if (isSessionTransferring(ds)) {
        return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, locDs) } };
      }
      const needsCompactWake = !ds.worker || ds.worker.killed;
      if (needsCompactWake && (!ds.session.suspendedColdResume || !ds.hasHistory
        || !ds.session.cliSessionId || ds.adoptedFrom || ds.session.adoptedFrom
        || ds.initConfig?.adoptMode || isRemoteBackendSession(ds))) {
        return { toast: { type: 'warning', content: t('card.action.compact_no_worker', undefined, locDs) } };
      }
      // Defense-in-depth: the router already refuses raw passthrough for CLIs with
      // no raw input surface (resolvePassthroughCommands returns an empty set), but
      // this button path previously had NO cliId gate at all — which is exactly how a
      // builder-side gate that hand-wrote a single cliId let mira/mir/dsh/ebsd grow a
      // button whose /compact gets dropped as non-frame input or, worse, delivered to
      // the model as an ordinary user message. Refuse here too, so the button path can
      // never reopen a channel the router deliberately closed.
      const compactCliId = sessionCliId(ds);
      const isAcpCompact = compactCliId === 'codex-app' || compactCliId === 'minimax' || compactCliId === 'atomcode' || compactCliId === 'qodercli' || compactCliId === 'onlyloops';
      if (!cliSupportsCompactAction(compactCliId, { dshRuntime: getBot(ds.larkAppId).config.dshRuntime })) {
        return { toast: { type: 'warning', content: t('card.action.compact_unsupported', undefined, locDs) } };
      }
      // ACP compaction is a separate turn, not interactive steering. Wait for
      // the business turn and any queued input before rotating reply ownership.
      if (isAcpCompact && (!ds.cliReady || !sessionAcceptsDirectCommand(ds))) {
        return { toast: { type: 'warning', content: t('card.action.compact_busy', undefined, locDs) } };
      }
      if (!deps.deliverPassthroughCommand) {
        return { toast: { type: 'warning', content: t('card.action.compact_unsupported', undefined, locDs) } };
      }
      if (needsCompactWake) {
        // A deliberately parked local CLI retains its native history. Wake it
        // without a model prompt; raw_input waits for native startup readiness.
        // ACP runtimes need their own ready-turn contract and cannot use this path.
        if (isAcpCompact || isSessionRestartInFlight(ds) || hasProtectedSessionMutationOwnership(ds)) {
          return { toast: { type: 'warning', content: t('card.action.compact_busy', undefined, locDs) } };
        }
        const parkedSession = ds.session;
        const parkedHistoryId = parkedSession.cliSessionId;
        const restoreParkedAfterFailedWake = () => {
          // forkWorker clears the parked marker before spawning. A synchronous
          // failure must leave this same idle history eligible for another click.
          // Never resurrect a closed/replaced session or undo accepted work.
          if (ds.session !== parkedSession || parkedSession.status !== 'active'
            || parkedSession.cliSessionId !== parkedHistoryId || (ds.worker && !ds.worker.killed)
            || isSessionTransferring(ds) || hasProtectedSessionMutationOwnership(ds)
            || parkedSession.suspendedColdResume === true) return;
          parkedSession.suspendedColdResume = true;
          try { sessionStore.updateSession(parkedSession); }
          catch (err) { logger.warn(`[${tag(ds)}] compact wake rollback persistence failed: ${String(err)}`); }
        };
        try {
          if (!forkWorker(ds, '', true)) {
            restoreParkedAfterFailedWake();
            return { toast: { type: 'warning', content: t('card.action.compact_failed', undefined, locDs) } };
          }
        } catch (err) {
          restoreParkedAfterFailedWake();
          logger.warn(`[${tag(ds)}] compact wake failed: ${String(err)}`);
          return { toast: { type: 'warning', content: t('card.action.compact_failed', undefined, locDs) } };
        }
      }
      let delivered = false;
      const onDelivered = () => {
        delivered = true;
        // Fence at IPC acceptance, before subsequent card persistence can
        // throw. A second click must not replay an already submitted command.
        if (isAcpCompact) ds.cliReady = false;
      };
      try {
        const accepted = deps.deliverPassthroughCommand(ds, '/compact', {
          anchor: sessionAnchorId(ds),
          senderOpenId: operatorOpenId,
          senderIsBot: false,
          messageId: cardMessageId ?? `compact-${Date.now()}`,
          // Every click is a distinct execution, even on the same stable card.
          turnId: `compact-${randomUUID()}`,
          compactCardAction: true,
          // A chat-scope card's root_id is the chat id, not a message: passing it
          // on would freeze an unreplyable thread target for this turn.
          replyRootId: ds.scope === 'chat' ? undefined : rootId,
          onDelivered,
        });
        // Legacy injected dependencies return void rather than an acceptance receipt.
        if (!delivered && accepted !== false) onDelivered();
      } catch (err) {
        logger.warn(`[${tag(ds)}] compact command delivery failed: ${String(err)}`);
      }
      if (!delivered) {
        return { toast: { type: 'warning', content: t('card.action.compact_failed', undefined, locDs) } };
      }
      logger.info(`[${tag(ds)}] compact_session: /compact passthrough sent`);
      return { toast: { type: 'success', content: t('card.action.compact_sent', { cliName: sessionCliDisplayName(ds) }, locDs) } };
    }

    if (actionType === 'open_execution_details') {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      const rejected = () => ({ toast: { type: 'warning' as const, content: t('card.action.details_unavailable', undefined, loc) } });
      if (!ds || !operatorOpenId || ds.larkAppId !== larkAppId || ds.session.status !== 'active'
        || isSessionTransferring(ds) || isStreamingCardParkedOrPending(ds)
        || rootId !== sessionAnchorId(ds) || value.session_id !== ds.session.sessionId
        || !cardMessageId || cardMessageId !== ds.streamCardId || !ds.streamCardNonce || value.card_nonce !== ds.streamCardNonce
        || (data.context?.open_chat_id && data.context.open_chat_id !== ds.chatId)
        || typeof value.detail_token !== 'string') return rejected();
      const result = openCodexAppDetails(ds, value.detail_token);
      if (result === 'unavailable') return rejected();
      return { toast: { type: 'info' as const, content: t(result === 'opening'
        ? 'card.action.details_opening' : 'card.action.details_existing', undefined, loc) } };
    }

    // bots.json streamingCardCommandButtons: type one configured slash command
    // into the live CLI, same raw passthrough as 「压缩」. The card names the
    // button by position + fingerprint; the command comes from live config.
    if (actionType === 'run_card_command') {
      const locDs = localeForBot(ds?.larkAppId ?? larkAppId);
      const warn = (key: string) => ({ toast: { type: 'warning', content: t(key, undefined, locDs) } });
      if (!ds) return warn('card.action.session_gone');
      if (isSessionTransferring(ds)) return warn('cmd.session.transfer_in_progress');
      const index = Number(value.command_index);
      const offered = Number.isInteger(index) && index >= 0 ? streamingCardCommandButtonsFor(ds)?.[index] : undefined;
      const button = offered && offered.digest === value.command_digest
        ? resolveStreamingCardCommandButtons(getBot(ds.larkAppId).config)[index] : undefined;
      if (!offered || !button) return warn('card.action.command_button_stale');
      if (!ds.worker || ds.worker.killed) return warn('card.action.command_button_no_worker');
      if (!deps.deliverPassthroughCommand) return warn('card.action.command_button_failed');
      const click = {
        operatorOpenId,
        operatorUnionId: typeof data?.operator?.union_id === 'string' ? data.operator.union_id : undefined,
        cardMessageId,
        rootId: typeof rootId === 'string' && rootId ? rootId : undefined,
      };
      // A queued click for a DIFFERENT button is displaced by this click (an
      // overwrite while busy, or the direct delivery at a boundary that cancels
      // the wait). The displaced clicker was shown a "queued" toast, so leave
      // one short notice instead of losing the action silently. An identical
      // re-click only refreshes the same intent, which still runs once.
      const noticeSuperseded = (old: { label: string; rootId?: string }) => {
        const text = t('card.action.command_button_queue_superseded', { label: old.label }, locDs);
        void sessionReply(old.rootId ?? sessionAnchorId(ds), text, 'text')
          .catch(err => logger.warn(`[${tag(ds)}] superseded card-command notice failed: ${String(err)}`));
      };
      // Never type into a running turn or right behind a command that has not
      // settled: the passthrough would take over that turn's reply binding.
      // Hold the click for the next settled boundary.
      if (!liveSessionAtTurnBoundary(ds)) {
        const previous = queueCardCommand(ds, {
          ...click,
          index,
          digest: offered.digest,
          label: button.label,
          sessionId: ds.session.sessionId,
          nativeSessionId: ds.session.cliSessionId,
        });
        if (previous && previous.digest !== offered.digest) noticeSuperseded(previous);
        logger.info(`[${tag(ds)}] run_card_command: ${button.command.split(' ')[0]} queued until the session is free`);
        return { toast: { type: 'info', content: t('card.action.command_button_queued', { command: button.command }, locDs) } };
      }
      // A newer click at the boundary wins over one still waiting.
      const cancelled = cancelQueuedCardCommand(ds);
      if (cancelled && cancelled.digest !== offered.digest) noticeSuperseded(cancelled);
      let delivered = false;
      try {
        delivered = deliverCardCommand(ds, button.command, click, deps.deliverPassthroughCommand);
      } catch (err) {
        logger.warn(`[${tag(ds)}] card command delivery failed: ${String(err)}`);
      }
      if (!delivered) return warn('card.action.command_button_failed');
      logger.info(`[${tag(ds)}] run_card_command: ${button.command.split(' ')[0]} passthrough sent`);
      return { toast: { type: 'success', content: t('card.action.command_button_sent', { command: button.command }, locDs) } };
    }

    // Reply-card overflow menu: option picks the action (action.option), while
    // session binding lives on the shared overflow value.
    if (actionType === REPLY_CARD_MENU_ACTION) {
      const effectiveAppId = ds?.larkAppId ?? larkAppId;
      const loc = localeForBot(effectiveAppId);
      if (!effectiveAppId || getBot(effectiveAppId).config.replyCardActions !== true) {
        return { toast: { type: 'warning', content: t('card.reply_actions.disabled', undefined, loc) } };
      }
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.reply_actions.session_gone', undefined, loc) } };
      }
      const option = typeof action?.option === 'string' ? action.option : '';
      if (option === 'terminal' && operatorOpenId) {
        const sent = await deliverMenuTerminalLink(ds, operatorOpenId, rootId, sessionReply);
        // Only the private write-link path shows a "link sent" toast; the
        // platform read-only card is itself the visible feedback.
        return sent === 'write-sent'
          ? { toast: { type: 'success', content: t('card.action.write_link_sent', undefined, loc) } }
          : {};
      }
      if (option === 'close' && operatorOpenId) {
        // In durable-primary deployments only the canonical streaming card is
        // admitted by the lifecycle fence (streamCardId === clicked message).
        // A separate confirm card could never pass — surface the same guidance
        // instead of sending a doomed two-step card.
        if (coordinationModeIsPrimary()) {
          return { toast: { type: 'warning', content: t('card.action.primary_lifecycle_unavailable', undefined, loc) } };
        }
        const cardJson = buildMenuCloseConfirmCard(ds, rootId, loc);
        await deliverEphemeralOrReply(ds, operatorOpenId, cardJson, 'interactive', () => sessionReply(rootId, cardJson, 'interactive'));
        return {};
      }
      if (option === 'model' && operatorOpenId) {
        // Same pre-check the submission does: CLIs without a raw passthrough
        // surface cannot switch via /model — say so instead of showing a picker
        // whose only outcome is a refusal.
        const claude = sessionUsesClaudeCode(ds);
        if ((claude && (!supportsClaudeSessionSettings(ds) || ds.session.principalLane))
          || !cliSupportsSessionModelAction(sessionCliId(ds), { dshRuntime: getBot(ds.larkAppId).config.dshRuntime })) {
          const cardJson = menuNoticeCard(t(claude ? 'card.session_settings.unsupported' : 'card.reply_actions.model_unsupported', undefined, loc));
          await deliverEphemeralOrReply(ds, operatorOpenId, cardJson, 'interactive',
            () => sessionReply(rootId, cardJson, 'interactive'));
          return {};
        }
        const pickerDs = ds;
        const pickerWorker = ds.worker;
        const pickerGeneration = ds.workerGeneration;
        return {
          toast: { type: 'info', content: t('card.reply_actions.model_loading', undefined, loc) },
          afterAck: async () => {
            const picker = await sessionModelPickerData(pickerDs);
            if (!canOperate(pickerDs.larkAppId, pickerDs.chatId, operatorOpenId, data?.operator?.union_id)
              || pickerDs.worker !== pickerWorker || pickerDs.workerGeneration !== pickerGeneration
              || (pickerDs.worker?.killed && !(claude && pickerDs.session.suspendedColdResume))
              || (claude && !supportsClaudeSessionSettings(pickerDs)) || isSessionTransferring(pickerDs)) return;
            await deliverSessionModelPicker(pickerDs, rootId, operatorOpenId, 'reply_model_pick', loc, picker, sessionReply);
          },
        };
      }
      return {};
    }

    // Model pick from the reply-card menu. Passthrough `/model <slug>` into the
    // live session, gated like compact_session plus an idle boundary and a
    // strict slug whitelist (PTY injection must never carry free text).
    if (actionType === 'session_model_unpin') {
      if (!ds || !operatorOpenId || !canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) return { toast: { type: 'warning', content: '没有操作权限或会话已失效' } };
      if (value.expected_pin_set_at !== ds.session.modelPin?.setAt) return { toast: { type: 'warning', content: '话题固定已变更，请刷新卡片后重试。' } };
      try { if (writeSessionModelPin(ds, undefined) === false) return { toast: { type: 'info', content: '本话题未固定，无需解除。' } }; }
      catch (error) { return { toast: { type: 'warning', content: String(error instanceof Error ? error.message : error) } }; }
      return { toast: { type: 'success', content: '已解除话题固定，下次启动 CLI 生效；可空闲后 /restart。' } };
    }
    if (actionType === 'reply_model_pick' || actionType === 'session_model_pick') {
      const loc = localeForBot(ds?.larkAppId ?? larkAppId);
      if (!ds) {
        return { toast: { type: 'warning', content: t('card.reply_actions.session_gone', undefined, loc) } };
      }
      const inline = actionType === 'session_model_pick' && value.stream_card_version !== undefined;
      const currentInline = () => {
        if (!inline) return true;
        if (!ds || !cardMessageId || cardMessageId !== ds.streamCardId || value.session_id !== ds.session.sessionId
          || !ds.streamCardNonce || value.card_nonce !== ds.streamCardNonce || isStreamingCardParkedOrPending(ds)) return false;
        const control = sessionReasoningControl(ds)?.onlyloops;
        return control?.modelPicker && value.expected_model === (control.currentModel ?? '');
      };
      const rejectPick = (key: string) => ({
        toast: { type: 'warning', content: t(key, undefined, loc) },
        // A rejected selection must not leave a live card displaying an unapplied model.
        ...(inline && currentInline() ? {
          card: { type: 'raw' as const, data: JSON.parse(buildStreamingCardJson(ds)) },
        } : {}),
      });
      if (!currentInline()) return { toast: { type: 'warning', content: t('card.models.changed', undefined, loc) } };
      if (actionType === 'reply_model_pick' && getBot(ds.larkAppId).config.replyCardActions !== true) {
        return { toast: { type: 'warning', content: t('card.reply_actions.disabled', undefined, loc) } };
      }
      if (isSessionTransferring(ds)) {
        return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, loc) } };
      }
      const dormantPick = canPickDormantRoute(ds);
      if (!dormantPick && (!ds.worker || ds.worker.killed)) {
        return { toast: { type: 'warning', content: t('daemon.cmd_needs_active_cli', { cmd: '/model' }, loc) } };
      }
      const cliId = sessionCliId(ds);
      // Restart-applied model picks (Codex/OnlyLoops/TraeX terminal mode) never
      // reach the raw `/model` transport, so a missing delivery seam must not
      // reject them. Hybrid-RPC TraeX still needs the native write; resolve
      // the mode from the same live source the restart IPC uses (the bot
      // preference can be hot-toggled after spawn).
      const modelPickRestartOnly = modelPickUsesManagedRestart(cliId, {
        rpcHybrid: isEffectiveCodexRpcInputForRestart(ds),
      });
      if (!cliSupportsSessionModelAction(cliId, { dshRuntime: getBot(ds.larkAppId).config.dshRuntime })
        || (!modelPickRestartOnly && !deps.deliverPassthroughCommand)) {
        return rejectPick('card.reply_actions.model_unsupported');
      }
      if (!dormantPick && !sessionAcceptsDirectCommand(ds)) {
        return rejectPick('card.reply_actions.model_busy');
      }
      const slug = typeof action?.option === 'string' ? action.option : '';
      if (!MODEL_SLUG_PATTERN.test(slug)) {
        return rejectPick('card.reply_actions.model_unsupported');
      }
      // Same catalogue terms the picker offered (same selection key + live
      // wins/static fallback); a slug not in the current list is refused even
      // if the 10-minute probe cache flipped since the picker rendered.
      const worker = ds.worker;
      const workerGeneration = ds.workerGeneration;
      const sessionWorkerGeneration = ds.session.workerGeneration;
      if (hasSharedCodexEndpoint(ds) || value.shared_codex_binding !== undefined) {
        if (!worker || cliId !== 'codex' || typeof value.shared_codex_binding !== 'string'
          || !hasSharedCodexEndpoint(ds) || !operatorOpenId) return rejectPick('card.models.changed');
        if (resolveBotDisabledPassthroughCommands(ds.larkAppId).has('/model')) {
          return rejectPick('card.reply_actions.model_disabled_passthrough');
        }
        // An external thread cannot inherit a launch pin. Recheck authority and
        // worker identity after discovery, immediately before the only write.
        const result = await applySharedCodexModel(ds, slug, value.shared_codex_binding, () =>
          getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType) === ds
          && ds.session.status === 'active' && ds.worker === worker && !worker.killed
          && ds.workerGeneration === workerGeneration && ds.session.workerGeneration === sessionWorkerGeneration
          && validatePrincipalLaneCardActionAuthority(ds, cardMessageId, activeSessions)
          && canOperate(ds.larkAppId, ds.chatId, operatorOpenId)
          && (actionType !== 'reply_model_pick' || getBot(ds.larkAppId).config.replyCardActions === true)
          && !isSessionTransferring(ds) && !isSessionRestartInFlight(ds) && sessionAcceptsDirectCommand(ds)
          && !resolveBotDisabledPassthroughCommands(ds.larkAppId).has('/model'));
        if (result === 'busy') return rejectPick('card.reply_actions.model_busy');
        if (result === 'changed') return rejectPick('card.models.changed');
        if (result !== 'updated') return rejectPick('card.models.shared_unconfirmed');
        return { toast: { type: 'success', content: t('card.models.shared_updated', { model: slug }, loc) } };
      }
      const selection = await sessionModelPickerData(ds, { includeLoad: false });
      if (!selection.models.includes(slug) || !selection.canApply()) {
        return rejectPick('card.reply_actions.model_unsupported');
      }
      if (hasSharedCodexEndpoint(ds)) return rejectPick('card.models.changed');
      // Model discovery can yield to a business turn, permission revocation or
      // session replacement. Revalidate immediately before the synchronous send.
      if (getSessionByActionValue(activeSessions, rootId, ds.larkAppId, value.session_id, actionType) !== ds
        || !currentInline()
        || ds.session.status !== 'active' || ds.worker !== worker
        || ds.workerGeneration !== workerGeneration || ds.session.workerGeneration !== sessionWorkerGeneration
        || (dormantPick ? !ds.session.suspendedColdResume : !ds.worker || ds.worker.killed)
        || !validatePrincipalLaneCardActionAuthority(ds, cardMessageId, activeSessions)) {
        return { toast: { type: 'warning', content: t('card.reply_actions.session_gone', undefined, loc) } };
      }
      if (!operatorOpenId || !canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) {
        return { toast: { type: 'warning', content: t('daemon.cmd_allowed_users_only', { cmd: '/models' }, loc) } };
      }
      if (actionType === 'reply_model_pick' && getBot(ds.larkAppId).config.replyCardActions !== true) {
        return { toast: { type: 'warning', content: t('card.reply_actions.disabled', undefined, loc) } };
      }
      if (isSessionTransferring(ds) || (!dormantPick && !sessionAcceptsDirectCommand(ds))) {
        return rejectPick('card.reply_actions.model_busy');
      }
      if (sessionCliId(ds) !== cliId
        || !cliSupportsSessionModelAction(cliId, { dshRuntime: getBot(ds.larkAppId).config.dshRuntime })) {
        return rejectPick('card.reply_actions.model_unsupported');
      }
      // A bot-level `disabledPassthroughCommands: ['/model']` is authoritative
      // for the whole model-change family. The reply-card picker otherwise
      // writes the model pin and restarts the session to apply the model via
      // launch config even when the `/model <slug>` delivery is blocked, which
      // would bypass the blacklist and show contradictory feedback. Refuse
      // before any pin/delivery/restart side effect.
      if (resolveBotDisabledPassthroughCommands(ds.larkAppId).has('/model')) {
        return rejectPick('card.reply_actions.model_disabled_passthrough');
      }
      const pinError = validateModelPin({ model: slug }, { cliId, backendType: ds.session.backendType });
      if (pinError || ds.adoptedFrom || isRemoteBackendSession(ds) || isSessionRestartInFlight(ds)) {
        return { toast: { type: 'warning', content: pinError ?? '当前会话不能安全重启以应用话题固定' } };
      }
      // R18：reply-menu pin 落盘前同样做新鲜 replace 名单复核。
      const freshStrict = readSessionStrictModels(ds);
      if (freshStrict && !freshStrict.includes(slug)) {
        return { toast: { type: 'warning', content: t('card.models.changed', undefined, loc) } };
      }
      const beforePin = ds.session.modelPin ? { ...ds.session.modelPin } : undefined;
      try {
        writeSessionModelPin(ds, { model: slug, source: 'card', setBy: operatorOpenId, setAt: new Date().toISOString() });
      } catch (error) { return { toast: { type: 'warning', content: String(error instanceof Error ? error.message : error) } }; }
      if (dormantPick) return { toast: { type: 'success', content: t('card.models.saved_dormant', { model: selection.modelLabels?.[slug] ?? slug }, loc) } };
      const writtenPin = ds.session.modelPin;
      const view = resolveSessionModelPinView(ds, getBot(ds.larkAppId).config);
      if (view?.shadowedBy) return { toast: { type: 'warning', content: modelPinText(view) + '；本次未透传或重启 CLI。' } };
      const selectedEffort = ds.session.modelPin?.effort;
      // Resolved AFTER the pin write: a TraeX Auto session's launch choice is
      // the virtual `auto`, which forces terminal mode even when the bot's RPC
      // preference is on; pinning a concrete model removes the auto policy and
      // can make the very next resolution hybrid RPC. The restart IPC must carry
      // the same post-pin answer, and it is frozen there for this restart.
      let traexRpcHybrid = false;
      let traexLaunchModel: string | null | undefined;
      if (cliId === 'onlyloops') {
        const live = await updateOnlyLoopsRuntimeConfig(ds);
        if (live.status === 'applied' || live.status === 'future_only') {
          const suffix = live.status === 'applied'
            ? '，已实时热切换生效（无需重启 CLI）'
            : '，已更新运行配置，从下一轮生效（无需重启 CLI）';
          logger.info(`[${tag(ds)}] reply-card menu: onlyloops model ${slug} applied live (${live.status})`);
          return { toast: { type: 'success', content: `已固定到本话题：${slug}${selectedEffort ? ` · ${selectedEffort}` : ''}${suffix}` } };
        }
        if (live.status === 'invalid') {
          const pinReplacedConcurrently = ds.session.modelPin !== writtenPin;
          let rollbackFailed = false;
          if (!pinReplacedConcurrently) {
            try {
              writeSessionModelPin(ds, beforePin);
            } catch (rollbackError) {
              rollbackFailed = true;
              logger.warn(`[${tag(ds)}] OnlyLoops 卡片切模型非法配置回滚话题 pin 失败: ${String(rollbackError instanceof Error ? rollbackError.message : rollbackError)}`);
            }
          }
          if (rollbackFailed) {
            return { toast: { type: 'warning', content: 'OnlyLoops 不支持该模型/强度配置，实时切换未生效，且原设置回滚失败，请重新选择受支持的模型。' } };
          }
          if (pinReplacedConcurrently) {
            return { toast: { type: 'warning', content: 'OnlyLoops 不支持该模型/强度配置，本次未生效；已保留并发更新后的最新模型设置。' } };
          }
          return { toast: { type: 'warning', content: 'OnlyLoops 不支持该模型/强度配置，已恢复原设置。' } };
        }
        const restart = requestSessionRestart(ds, { source: 'card', notify: async status => {
          if (status === 'failed' || status === 'timed_out') await routeSessionReply(sessionAnchorId(ds), '话题固定已保存，但模型切换未完成；请在会话空闲后 /restart。', 'text', ds.larkAppId);
        } }, { applyModelPinNow: true });
        if (!restart || restart.startFailure) {
          return { toast: { type: 'warning', content: '已固定到本话题；CLI 应用失败，请空闲后 /restart。' } };
        }
        return { toast: { type: 'success', content: `已固定到本话题：${slug}${selectedEffort ? ` · ${selectedEffort}` : ''}，正在重启 CLI 应用` } };
      }
      if (cliId === 'codex') {
        // A model pin is applied by the managed restart. Sending /model as well
        // races its text/Enter write against teardown, and a deferred replay can
        // become an ordinary prompt in an RPC viewer. Use one control path only.
        const restart = requestSessionRestart(ds, { source: 'card', notify: async status => {
          if (status === 'failed' || status === 'timed_out') await routeSessionReply(sessionAnchorId(ds), '话题固定已保存，但模型切换未完成；请在会话空闲后重新选择模型。', 'text', ds.larkAppId);
        } }, { applyModelPinNow: true });
        if (!restart || restart.startFailure) {
          return { toast: { type: 'warning', content: '已固定到本话题；CLI 应用失败，请空闲后重新选择模型。' } };
        }
        logger.info(`[${tag(ds)}] reply-card menu: model pin ${slug} applying via managed restart`);
        return { toast: { type: 'success', content: `已固定到本话题：${slug}${selectedEffort ? ` · ${selectedEffort}` : '（未固定推理强度）'}，正在重启 CLI 应用` } };
      }
      if (cliId === 'traex') {
        // Re-resolve AFTER the pin write (see selectedEffort note): the answer
        // must be the post-pin launch mode the restart IPC will use.
        traexRpcHybrid = isEffectiveCodexRpcInputForRestart(ds);
        // Pure resolution only: requestSessionRestart records the launch model
        // at dispatch time, after its previous-model snapshots, so a failed
        // send can roll back to the generation that is still running.
        try {
          traexLaunchModel = latestModelForRespawn(ds, { record: false });
        } catch {
          traexLaunchModel = undefined;
        }
        if (!traexRpcHybrid) {
          // TraeX applies the pin through the respawn argv (`traex resume
          // --model <pin>`). The legacy `/model` write is redundant here and
          // races the text/Enter submission window against worker teardown: a
          // rejected write reports raw_input_write_failed even though the
          // replacement process comes up with the pinned model. Freeze the
          // terminal mode for this restart so a hot toggle during a deferred
          // dispatch cannot flip the IPC to remote resume (which omits --model).
          const restart = requestSessionRestart(ds, { source: 'card', notify: async status => {
            if (status === 'failed' || status === 'timed_out') await routeSessionReply(sessionAnchorId(ds), '话题固定已保存，但 CLI 重启未完成；请空闲后 /restart。', 'text', ds.larkAppId);
          } }, { applyModelPinNow: true, codexRpcInput: false, model: traexLaunchModel });
          if (!restart || restart.startFailure) {
            return { toast: { type: 'warning', content: '已固定到本话题；CLI 应用失败，请空闲后 /restart。' } };
          }
          logger.info(`[${tag(ds)}] reply-card menu: traex model pin ${slug} applying via managed restart`);
          return { toast: { type: 'success', content: `已固定到本话题：${slug}${selectedEffort ? ` · ${selectedEffort}` : '（未固定推理强度）'}，正在重启 CLI 应用` } };
        }
        // Hybrid RPC: the `--remote resume` argv omits `--model` and TraeX has
        // no settings/update pin channel yet, so the native `/model` write below
        // is still required. Without a delivery seam the saved pin cannot be
        // applied; roll it back (unless a concurrent action replaced it).
        if (!deps.deliverPassthroughCommand) {
          let rollbackFailed = false;
          if (ds.session.modelPin === writtenPin) {
            try {
              writeSessionModelPin(ds, beforePin);
            } catch (rollbackError) {
              rollbackFailed = true;
              logger.warn(`[${tag(ds)}] TraeX 卡片切模缺少透传接缝，回滚话题 pin 失败: ${String(rollbackError instanceof Error ? rollbackError.message : rollbackError)}`);
            }
          }
          if (rollbackFailed) {
            return { toast: { type: 'warning', content: '模型固定已保存，但当前会话无法透传切换且回滚失败；请空闲后 /restart。' } };
          }
          return rejectPick('card.reply_actions.model_unsupported');
        }
      }
      if (!deps.deliverPassthroughCommand) {
        return { toast: { type: 'warning', content: t('card.reply_actions.model_unsupported', undefined, loc) } };
      }
      let delivered = false;
      try {
        const accepted = deps.deliverPassthroughCommand(ds, `/model ${slug}`, {
          anchor: sessionAnchorId(ds),
          senderOpenId: operatorOpenId,
          senderIsBot: false,
          messageId: cardMessageId ?? `reply-model-${Date.now()}`,
          // Each click is a distinct command, even when reusing a picker card.
          turnId: `${cardMessageId ?? 'model'}#model-${randomUUID()}`,
          // A chat-scope anchor is a chat id, not a replyable message id.
          replyRootId: ds.scope === 'chat' ? undefined : rootId,
          onDelivered: () => { delivered = true; },
        });
        // Legacy injected dependencies return void; the daemon returns a boolean.
        delivered ||= accepted !== false;
      } catch (err) {
        logger.warn(`[${tag(ds)}] model command delivery failed: ${String(err)}`);
      }
      // Hybrid-RPC TraeX freezes the post-pin RPC mode for this restart; other
      // CLIs and live-resolved paths keep the existing call shape.
      const restart = traexRpcHybrid
        ? requestSessionRestart(ds, { source: 'card', notify: async status => {
            if (status === 'failed' || status === 'timed_out') await routeSessionReply(sessionAnchorId(ds), '话题固定已保存，但 CLI 重启未完成；请空闲后 /restart。', 'text', ds.larkAppId);
          } }, { codexRpcInput: true, model: traexLaunchModel })
        : requestSessionRestart(ds, { source: 'card', notify: async status => {
            if (status === 'failed' || status === 'timed_out') await routeSessionReply(sessionAnchorId(ds), '话题固定已保存，但 CLI 重启未完成；请空闲后 /restart。', 'text', ds.larkAppId);
          } });
      if (!restart || restart.startFailure) {
        return { toast: { type: 'warning', content: '已固定到本话题；CLI 应用失败，请空闲后 /restart。' } };
      }
      if (!delivered) return { toast: { type: 'warning', content: '已固定到本话题；透传未入队，正在通过 CLI 重启应用。' } };
      logger.info(`[${tag(ds)}] reply-card menu: /model ${slug} passthrough sent`);
      return { toast: { type: 'success', content: `已固定到本话题：${slug}${selectedEffort ? ` · ${selectedEffort}` : '（未固定推理强度）'}，正在重启 CLI 应用` } };
    }

    if (actionType === 'reply_menu_cancel') return {};

    // Quick-action keys (Esc, ^C, Tab, Space, Enter, ←↑↓→, ½ page) — forward to worker.
    if (actionType === 'term_action' && ds) {
      if (ds.session.pendingForkSession && sessionCliId(ds) === 'antigravity') {
        return { toast: { type: 'warning', content: t('cmd.stop.fork_pending', undefined, localeForBot(ds.larkAppId)) } };
      }
      if (isSessionTransferring(ds)) {
        return {
          toast: {
            type: 'warning',
            content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)),
          },
        };
      }
      const key = value?.key as TermActionKey | undefined;
      if (!key) return;
      if (ds.worker) {
        sendWorkerSessionInput(ds, { type: 'term_action', key });
        logger.info(`[${tag(ds)}] term_action: ${key}`);
      }
      if (ds.streamCardId && ds.streamCardId !== CARD_POSTING_SENTINEL && workerHasInitialized(ds)) {
        const effectiveCliId = sessionCliId(ds);
        const readUrl = ownerDmCardTerminalUrlFor(ds, liveReadableTerminalUrlFor(ds));
        const turnTitle = resolveStreamingCardTitle(
          ds.session,
          ds.currentTurnTitle,
          getCliDisplayName(effectiveCliId),
          {
            autoTitle: getBot(ds.larkAppId).config.streamingCardAutoTitle === true,
            topicRootId: resolveSharedTopicRootId(ds.session, ds.currentTurnId),
          },
        );
        // workerHasInitialized() also passes for a restored session that kept
        // its Web Terminal port, so the status cannot assume a running CLI.
        const status = cachedStreamingCardStatus(ds);
        const cardJson = buildStreamingCard(
          streamingCardSession(ds),
          sessionAnchorId(ds),
          readUrl,
          turnTitle,
          ds.lastScreenContent || '',
          status,
          effectiveCliId,
          ds.displayMode ?? 'screenshot',
          ds.streamCardNonce,
          streamingCardPresentationImageKey(ds),
          cardAdoptMode(ds),
          false,
          localeForBot(ds.larkAppId),
          status === 'limited' ? ds.usageLimit : undefined,
          writableTerminalLinkFor(ds),
          isLocalCliOpenReady(ds, { cliId: effectiveCliId }),
          getDaemonStreamingCardUsageSnapshot(ds, effectiveCliId),
          sessionRuntimeDisplayName(ds),
          codexServiceTierBadge(effectiveCliId, ds.codexServiceTier),
          cachedStreamCardLabel(ds),
          dshRuntimeForSession(ds),
          resolveHiddenStreamingCardButtons(getBot(ds.larkAppId).config),
          false,
          substituteCardControlFor(ds),
          ds.keysPanelOpen === true,
          codexAppStopCardTarget(ds),
          resolveStreamingCardFoldedLayout(getBot(ds.larkAppId).config),
          undefined,
          clickedCardMoreActionsPinned(ds, cardMessageId),
          getBot(ds.larkAppId).config,
        );
        try { return JSON.parse(cardJson); } catch { /* fall through */ }
      }
      return;
    }

    if (actionType === 'skip_repo' && ds) {
      const locDs = localeForBot(ds.larkAppId);
      // Only the live posted card may act — covers consumed, wrong card, and
      // post-restart (repoCardMessageId is in-memory and empty after reboot).
      if (cardMessageId && !isActiveRepoCard(ds, cardMessageId)) {
        return { toast: { type: 'info', content: t('cmd.repo.card_already_consumed', undefined, locDs) } };
      }
      if (ds.pendingRepo) {
        if (ds.worktreeCreating || ds.pendingRepoCommitInFlight) {
          return {
            toast: {
              type: 'info',
              content: t('cmd.repo.worktree_in_progress', undefined, locDs),
            },
          };
        }
        const cwd = getSessionWorkingDir(ds);
        // "Start directly" is the same pending-start commit as choosing a
        // directory, just pinned to the current/default cwd. Reusing the shared
        // helper gives this card path the bot mutation, exact-owner recheck,
        // buffered-sidecar handling, and fork-before-release ordering.
        const started = await commitRepoSelection(
          { ds, rootId, cardMessageId, larkAppId: larkAppId ?? ds.larkAppId, operatorOpenId, activeSessions, sessionReply },
          cwd,
          cwd,
          {
            suppressConfirmReply: true,
            confirmReplyText: t('cmd.skip.opened', { cwd }, locDs),
            pinWorkingDir: false,
          },
        );
        if (started) {
          logger.info(`[${tag(ds)}] Skip repo, spawning CLI in ${cwd}`);
        }
      } else {
        await sessionReply(rootId, t('card.action.continue_using_current_repo', { cwd: getSessionWorkingDir(ds) }, locDs));
        deferRepoCardWithdraw(larkAppId, cardMessageId);
        ds.repoCardMessageId = undefined;
      }
    }

    // 「🔧 重建 worktree」on the working-directory recovery card: put the deleted
    // worktree back at its path on its branch, then resume the same session
    // there. Git can take many seconds, so ack with a toast and finish async.
    if (actionType === 'repo_rebuild_worktree' && ds) {
      const locDs = localeForBot(ds.larkAppId);
      // #4961: rebuild receipts echo the restored worktree absolute path;
      // apply the same audience gate as the rest of the recovery flow.
      const rebuildRedact = worktreeNoticeRedacted(ds.larkAppId, ds.chatType, operatorOpenId);
      const scrubRebuildText = (s: string, ...literalPaths: Array<string | undefined>): string =>
        rebuildRedact ? scrubWorktreeNoticeText(ds.larkAppId, s, getSessionWorkingDir(ds), locDs, literalPaths) : s;
      const recovery = ds.workingDirRecovery;
      if (!cardMessageId || !isActiveRepoCard(ds, cardMessageId) || recovery?.cardMessageId !== cardMessageId) {
        return { toast: { type: 'info', content: t('cmd.repo.card_already_consumed', undefined, locDs) } };
      }
      if (ds.worktreeCreating || ds.pendingRepoCommitInFlight) {
        return { toast: { type: 'info', content: t('cmd.repo.worktree_in_progress', undefined, locDs) } };
      }
      // Same refusal the other recovery outlets get from commitRepoSelection:
      // a remote lineage is retired only through its explicit close.
      if (isRemoteBackendSession(ds)) {
        await sessionReply(rootId, t('cmd.cd.remote_unsupported', undefined, locDs));
        return;
      }
      const commitCtx = { ds, rootId, cardMessageId, larkAppId, operatorOpenId, activeSessions, sessionReply };
      // A first message that never started rebuilds into its picker, like the
      // other outlets (see commitRepoSelection): the worktree is where it starts.
      if (!ds.pendingRepo) reclaimUnstartedOpening(ds, cardMessageId);
      // Retiring the card would leave a waiting first message with no picker;
      // if the directory is back, git says so and the card stays usable.
      if (!ds.pendingRepo && !workingDirRecoveryPending(ds)) {
        await retireMootRecoveryCard(commitCtx);
        return;
      }
      const origin = recovery.rebuild;
      if (!origin) return;
      ds.worktreeCreating = true;
      void (async () => {
        try {
          let creation;
          try {
            creation = await restoreDeletedWorktree(origin, recovery.path);
          } catch (e) {
            const errMsg = e instanceof Error ? e.message : String(e);
            logger.warn(`[${tag(ds)}] Rebuilding deleted worktree ${recovery.path} failed: ${errMsg}`);
            await sessionReply(rootId, scrubRebuildText(t('card.repo.recovery_rebuild_failed', { error: errMsg }, locDs), recovery.path));
            return;
          }
          // A `/cd` while git ran already moved the session; leave it there.
          if (ds.workingDirRecovery !== recovery || getSessionWorkingDir(ds) !== recovery.path) return;
          if (ds.pendingRepo) {
            const started = await commitRepoSelection(commitCtx, creation.path, pathBasename(creation.path) || creation.path, {
              suppressConfirmReply: true,
              confirmReplyText: t('card.repo.recovery_rebuilt_opening', { path: creation.path, branch: creation.branch }, locDs),
            });
            if (started) logger.info(`[${tag(ds)}] Rebuilt deleted worktree ${creation.path} on ${creation.branch}; first message starting there`);
          } else if (await moveSessionForRecovery(commitCtx, creation.path)) {
            await sessionReply(rootId, scrubRebuildText(t('card.repo.recovery_rebuilt', { path: creation.path, branch: creation.branch }, locDs), creation.path));
            logger.info(`[${tag(ds)}] Rebuilt deleted worktree ${creation.path} on ${creation.branch}`);
          }
        } catch (e) {
          logger.warn(`[${tag(ds)}] Worktree rebuild flow failed: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          ds.worktreeCreating = false;
        }
      })();
      return { toast: { type: 'info', content: t('card.repo.toast_rebuilding', undefined, locDs) } };
    }

    // Manual working-directory entry from the repo card form. The project scan
    // may not surface every useful directory; this mirrors `/repo <path>` from
    // the card. Permission is gated at the top (SENSITIVE_CARD_ACTIONS + pendingRepoOwner
    // exception), same as skip_repo. Always a plain commit — worktree creation
    // needs a scanned git repo root, not an arbitrary path.
    if (actionType === 'repo_manual_submit' && ds) {
      const locDs = localeForBot(ds.larkAppId);
      if (cardMessageId && !isActiveRepoCard(ds, cardMessageId)) {
        return { toast: { type: 'info', content: t('cmd.repo.card_already_consumed', undefined, locDs) } };
      }
      const rawPath = String(action?.form_value?.repo_manual_path ?? '').trim();
      if (!rawPath) {
        return { toast: { type: 'error', content: t('card.repo.manual_empty', undefined, locDs) } };
      }
      const validation = validateWorkingDir(rawPath, locDs);
      if (!validation.ok) {
        return { toast: { type: 'error', content: validation.error } };
      }
      // A worktree creation in flight holds the commit lock — a manual switch
      // interleaving there would double-fork (same guard as the plain switch).
      if (ds.worktreeCreating || ds.pendingRepoCommitInFlight) {
        return { toast: { type: 'info', content: t('cmd.repo.worktree_in_progress', undefined, locDs) } };
      }
      const selectedPath = validation.resolvedPath;
      const displayName = pathBasename(selectedPath) || selectedPath;
      await commitRepoSelection(
        { ds, rootId, cardMessageId, larkAppId, operatorOpenId, activeSessions, sessionReply },
        selectedPath,
        displayName,
      );
    }

    if (actionType === 'worktree_toggle_mode' && ds) {
      // Flip the persisted per-bot worktree picker mode (single ⇄ multi), then
      // re-send a fresh repo card in the new mode — a form can't ride an
      // in-place patch, so the old card is withdrawn and a new one posted.
      const locDs = localeForBot(ds.larkAppId);
      if (!cardMessageId || !ds.repoCardMessageId || cardMessageId !== ds.repoCardMessageId) {
        logger.warn(
          `[${tag(ds)}] Ignoring stale worktree-toggle picker ${cardMessageId ?? 'none'} `
          + `(current=${ds.repoCardMessageId ?? 'none'})`,
        );
        return { toast: { type: 'warning', content: t('card.repo.toast_stale_picker', undefined, locDs) } };
      }
      const spec = findConfigField('worktreeMultiPicker');
      if (!spec) return;
      const next = getBot(ds.larkAppId).config.worktreeMultiPicker !== true;
      const r = await applyConfigField(ds.larkAppId, spec, next);
      if (!r.ok) return { toast: { type: 'error', content: t('cmd.config.write_failed', { reason: r.reason }, locDs) } };
      const projects = lastRepoScan.get(ds.chatId) ?? [];
      const recovery = ds.workingDirRecovery?.cardMessageId === cardMessageId ? ds.workingDirRecovery : undefined;
      const newCard = buildRepoSelectCard(projects, getSessionWorkingDir(ds), rootId, locDs, next,
        recovery ? recoveryCardForm(ds, recovery) : undefined, recentRepoChoices(ds, projects, operatorOpenId));
      const oldCardMessageId = ds.repoCardMessageId;
      let newCardMessageId: string;
      try {
        // #4961: the rebuilt picker re-embeds the current/missing host path;
        // scrub its rendered prose for the audience before posting visibly.
        const safeCard = scrubWorktreeCardForAudience(
          ds.larkAppId, ds.chatType, operatorOpenId, newCard, getSessionWorkingDir(ds), locDs,
        );
        newCardMessageId = await sessionReply(rootId, safeCard, 'interactive');
      } catch (err) {
        logger.warn(
          `[${tag(ds)}] Failed to publish replacement repo picker; old card remains authoritative: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
        return { toast: { type: 'error', content: t('cmd.config.write_failed', { reason: err instanceof Error ? err.message : String(err) }, locDs) } };
      }
      try {
        // Switch durable authority before changing runtime identity or
        // withdrawing the old card. A failed write leaves the old picker fully
        // usable and makes the newly-published card stale by exact-ID guard.
        persistPendingRepoCardMessageId(ds, newCardMessageId);
      } catch (err) {
        logger.error(
          `[${tag(ds)}] Failed to persist replacement repo picker ${newCardMessageId}; `
          + `old picker ${oldCardMessageId} retained: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
        return { toast: { type: 'error', content: t('cmd.config.write_failed', { reason: err instanceof Error ? err.message : String(err) }, locDs) } };
      }
      ds.repoCardMessageId = newCardMessageId;
      if (recovery) recovery.cardMessageId = newCardMessageId;
      // The fresh ID is now durable. Withdrawal is best-effort and cannot
      // invalidate the new authority if Lark reports the old card missing.
      try { await deleteMessage(ds.larkAppId, oldCardMessageId); }
      catch { /* card already gone */ }
      return { toast: { type: 'info', content: t(next ? 'card.repo.toast_worktree_mode_switched' : 'card.repo.toast_worktree_mode_switched_back', undefined, locDs) } };
    }

    if (actionType === 'repo_worktree_submit' && ds) {
      const locDs = localeForBot(ds.larkAppId);
      if (!cardMessageId || !ds.repoCardMessageId || cardMessageId !== ds.repoCardMessageId) {
        logger.warn(
          `[${tag(ds)}] Ignoring stale worktree-submit picker ${cardMessageId ?? 'none'} `
          + `(current=${ds.repoCardMessageId ?? 'none'})`,
        );
        return { toast: { type: 'warning', content: t('card.repo.toast_stale_picker', undefined, locDs) } };
      }
      const selectedPaths = stringListFromLarkMultiSelect(action?.form_value?.repo_worktree_paths);
      if (selectedPaths.length === 0) {
        return { toast: { type: 'error', content: t('card.repo.worktree_empty', undefined, locDs) } };
      }
      if (ds.worktreeCreating || ds.pendingRepoCommitInFlight) {
        return { toast: { type: 'info', content: t('cmd.repo.worktree_in_progress', undefined, locDs) } };
      }
      const branch = String(action?.form_value?.repo_worktree_branch ?? '').trim() || undefined;
      const multiParent = selectedPaths.length > 1
        ? multiWorktreeParentPath(selectedPaths, branch ?? await worktreeSlugFromContextAI(ds.session.title, ds.pendingPrompt) ?? 'worktree')
        : undefined;
      if (multiParent) {
        const duplicateNames = duplicateMultiWorktreeChildNames(selectedPaths, lastRepoScan.get(ds.chatId));
        if (duplicateNames.length > 0) {
          return { toast: { type: 'error', content: t('card.repo.worktree_child_conflict', { names: duplicateNames.join(', ') }, locDs) } };
        }
      }
      const rootIdForAction = rootId;
      void handleCardAction({
        ...data,
        action: {
          value: { key: 'repo_worktree', root_id: rootIdForAction, repo_worktree_paths_json: JSON.stringify(selectedPaths), ...(branch ? { branch } : {}), ...(multiParent ? { parent_path: multiParent } : {}) },
          option: selectedPaths[0],
        },
      }, deps, larkAppId);
      return { toast: { type: 'info', content: t('card.repo.toast_worktree_creating', undefined, locDs) } };
    }
    return;
  }

  // Handle dropdown selections (option-based)
  const option = action?.option;
  if (!option) {
    logger.warn('Card action received but no option or action value');
    return;
  }
  if (Array.isArray(option)) {
    logger.warn('Card action received multi options for a single-select handler');
    return;
  }
  if (typeof option !== 'string') {
    logger.warn('Card action received non-string option for a single-select handler');
    return;
  }

  // Handle adopt session selection
  if (action?.value?.key === 'codex_app_thread_select' && option) {
    const rootId = action?.value?.root_id;
    if (!rootId) return;

    const sourceSessionId = action.value.source_session_id as string | undefined;
    const ds = larkAppId
      ? getSessionByCardSourceIdentity(activeSessions, rootId, larkAppId, sourceSessionId, action.value.key as string)
      : activeSessions.get(rootId);
    const sKey = ds ? activeSessionKey(ds) : (larkAppId ? sessionKey(rootId, larkAppId) : rootId);
    if (!ds) return;
    const sourceSession = ds.session;
    if (isSessionTransferring(ds)) {
      return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)) } };
    }

    if (!canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) {
      logger.info(`codex_app_thread_select blocked for non-operator user: ${operatorOpenId} (chat=${ds.chatId})`);
      return { toast: { type: 'error', content: t('card.grant.toast_no_repo_perm', undefined, localeForBot(ds.larkAppId)) } };
    }

    let selected: { threadId: string };
    try { selected = JSON.parse(option); } catch { return; }
    if (!selected.threadId) return;

    const botCfg = getBot(ds.larkAppId).config;
    const { isCodexExistingAppServerConfig } = await import('../../core/existing-app-server.js');
    if (botCfg.cliId !== 'codex-app' && !isCodexExistingAppServerConfig(botCfg.existingAppServer)) return;

    const pickerId = action.value.picker_id;
    const picker = pickerId && operatorOpenId ? takeNamedPicker(sourceSession, operatorOpenId, pickerId, selected.threadId) : undefined;
    if (pickerId && (!picker || ds.session.existingAppServerEndpoint || ds.adoptedFrom)) {
      return { toast: { type: 'warning', content: t('cmd.codex_app_adopt.expired', undefined, localeForBot(ds.larkAppId)) } };
    }

    const { listCodexAppThreads } = await import('../../services/codex-app-threads.js');
    let threads: Awaited<ReturnType<typeof listCodexAppThreads>>;
    try {
      threads = await listCodexAppThreads({
        codexBin: botCfg.cliPathOverride,
        cwd: getSessionWorkingDir(ds),
        ...(picker ? { projectCwd: picker.query.cwd, limit: 100 } : { limit: 80 }),
      });
    } catch (err: any) {
      await sessionReply(rootId, t('cmd.codex_app_adopt.list_failed', { error: err?.message ?? String(err) }, localeForBot(ds.larkAppId)));
      return;
    }
    if (
      ds.session !== sourceSession
      || ds.session.status !== 'active'
      || activeSessions.get(sKey) !== ds
      || isSessionTransferring(ds)
    ) {
      return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)) } };
    }
    const target = threads.find(t => t.threadId === selected.threadId);
    if (picker && (picker.routeRevision !== (sourceSession.projectRouteRevision ?? 0)
      || !target || target.cwd !== picker.query.cwd || target.name !== picker.titles.get(selected.threadId)
      || ds.session.existingAppServerEndpoint || ds.adoptedFrom)) {
      return { toast: { type: 'warning', content: t('cmd.codex_app_adopt.expired', undefined, localeForBot(ds.larkAppId)) } };
    }
    if (!target) {
      await sessionReply(rootId, t('cmd.codex_app_adopt.thread_not_found', { threadId: selected.threadId }, localeForBot(ds.larkAppId)));
      if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
      return;
    }

    const { startCodexAppThreadSession } = await import('../../core/command-handler.js');
    try {
      await startCodexAppThreadSession(target, ds, {
        activeSessions, sessionReply: authorizedPersonalOwnerDmAction ? routeSessionReply : deps.sessionReply, getActiveCount: () => 0, lastRepoScan,
      }, larkAppId, picker?.routeRevision);
    } catch (err) {
      // Surface the capability rejection as an error toast instead of letting
      // the card-action ack boundary log-and-empty-ack the click.
      if (err instanceof CodexAppAdoptZeroInjectionError) {
        return { toast: { type: 'error', content: t('cmd.codex_app_adopt.zero_injection_unsupported', undefined, localeForBot(ds.larkAppId)) } };
      }
      throw err;
    }
    if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
    return;
  }

  // Handle Antigravity shared-server conversation select card
  if (action?.value?.key === 'antigravity_shared_conv_select' && option) {
    const rootId = action?.value?.root_id;
    if (!rootId) return;

    const sourceSessionId = action.value.source_session_id as string | undefined;
    const ds = larkAppId
      ? getSessionByCardSourceIdentity(activeSessions, rootId, larkAppId, sourceSessionId, action.value.key as string)
      : activeSessions.get(rootId);
    const sKey = ds ? activeSessionKey(ds) : (larkAppId ? sessionKey(rootId, larkAppId) : rootId);
    if (!ds) return;
    const sourceSession = ds.session;
    if (isSessionTransferring(ds)) {
      return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)) } };
    }

    if (!canOperate(ds.larkAppId, ds.chatId, operatorOpenId)) {
      logger.info(`antigravity_shared_conv_select blocked for non-operator user: ${operatorOpenId} (chat=${ds.chatId})`);
      return { toast: { type: 'error', content: t('card.grant.toast_no_repo_perm', undefined, localeForBot(ds.larkAppId)) } };
    }

    if (
      ds.session.sharedServer
      || ds.session.existingAppServerEndpoint
      || ds.adoptedFrom
      || ds.session.adoptedFrom
    ) {
      await sessionReply(rootId, t('cmd.antigravity_shared_adopt.already_attached', undefined, localeForBot(ds.larkAppId)));
      if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
      return;
    }

    let selected: { conversationId: string };
    try { selected = JSON.parse(option); } catch { return; }
    if (!selected.conversationId) return;

    const botCfg = getBot(ds.larkAppId).config;
    const { isAntigravityExistingAppServerConfig } = await import('../../core/existing-app-server.js');
    if (botCfg.cliId !== 'antigravity' || !isAntigravityExistingAppServerConfig(botCfg.existingAppServer)) return;

    const { antigravitySharedBindingForSession } = await import('../../core/command-handler.js');
    let sourceBinding: ReturnType<typeof antigravitySharedBindingForSession>;
    try {
      sourceBinding = antigravitySharedBindingForSession(ds, botCfg);
    } catch (err: any) {
      await sessionReply(rootId, t('cmd.antigravity_shared_adopt.list_failed', { error: err?.message ?? String(err) }, localeForBot(ds.larkAppId)));
      return;
    }
    const { AgyCliServerClient } = await import('../../services/antigravity-shared-server.js');
    const client = new AgyCliServerClient({
      serverFile: sourceBinding.serverFile,
      home: sourceBinding.home,
    });
    let target: Awaited<ReturnType<typeof client.getConversation>>;
    try {
      target = await client.getConversation(selected.conversationId);
    } catch (err: any) {
      await sessionReply(rootId, t('cmd.antigravity_shared_adopt.list_failed', { error: err?.message ?? String(err) }, localeForBot(ds.larkAppId)));
      return;
    }
    if (
      ds.session !== sourceSession
      || ds.session.status !== 'active'
      || activeSessions.get(sKey) !== ds
      || isSessionTransferring(ds)
    ) {
      return { toast: { type: 'warning', content: t('cmd.session.transfer_in_progress', undefined, localeForBot(ds.larkAppId)) } };
    }
    if (
      ds.session.sharedServer
      || ds.session.existingAppServerEndpoint
      || ds.adoptedFrom
      || ds.session.adoptedFrom
    ) {
      await sessionReply(rootId, t('cmd.antigravity_shared_adopt.already_attached', undefined, localeForBot(ds.larkAppId)));
      if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
      return;
    }
    if (!target) {
      await sessionReply(rootId, t('cmd.antigravity_shared_adopt.conversation_not_found', { conversationId: selected.conversationId }, localeForBot(ds.larkAppId)));
      if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
      return;
    }

    const { startAntigravitySharedConversationSession } = await import('../../core/command-handler.js');
    try {
      await startAntigravitySharedConversationSession(
        target,
        ds,
        { activeSessions, sessionReply: authorizedPersonalOwnerDmAction ? routeSessionReply : deps.sessionReply, getActiveCount: () => 0, lastRepoScan },
        larkAppId,
        sourceBinding,
      );
    } catch (err: any) {
      await sessionReply(rootId, t('cmd.antigravity_shared_adopt.start_failed', {
        error: err?.message ?? String(err),
      }, localeForBot(ds.larkAppId)));
      return;
    }
    if (cardMessageId && larkAppId) deleteMessage(larkAppId, cardMessageId);
    return;
  }


  // Handle repo select card (option-based dropdowns: plain switch, or
  // `repo_worktree` = create a worktree from the picked repo and open that).
  // Require an explicit, recognized key: botmux's own dropdowns always set
  // `repo_switch` / `repo_worktree` (card-builder.ts). Treating a keyless
  // `option + root_id` as a plain switch let a hand-crafted card drive the
  // session's working dir to an arbitrary path — reject anything unrecognized.
  const repoKey = action?.value?.key;
  if (repoKey !== 'repo_switch' && repoKey !== 'repo_worktree') {
    logger.warn(`Card action: unrecognized repo dropdown key ${repoKey ?? '(none)'} — ignoring`);
    return;
  }
  const isWorktreeOpen = repoKey === 'repo_worktree';
  const selectedPath = option;
  const rootId = action?.value?.root_id;
  logger.info(`Card action: repo ${isWorktreeOpen ? 'worktree-open' : 'switch'} to ${selectedPath} (root_id: ${rootId})`);

  if (!rootId) {
    logger.warn('Card action: no root_id in action value');
    return;
  }

  const exactPicker = exactRepoPickerSession(activeSessions, rootId, larkAppId, cardMessageId);
  const targetDs = exactPicker === null
    ? undefined
    : exactPicker ?? (larkAppId ? activeSessions.get(sessionKey(rootId, larkAppId)) : undefined);
  if (!targetDs) {
    logger.warn(`Card action: no active session found for root ${rootId}`);
    return;
  }
  if (targetDs.pendingRepo && targetDs.session.pendingRepoSetup?.requiresConfirmation) {
    return { toast: { type: 'warning', content: t('card.repo.toast_stale_picker', undefined, localeForBot(targetDs.larkAppId)) } };
  }

  // The picker message id is the capability for every repo dropdown. Check it
  // before slug generation, worktreeCreating, git creation/push, or commit.
  // In particular the direct single-select `repo_worktree` callback does not
  // pass through the form-submit branch above, so relying on the later commit
  // check would allow a stale card to create an orphan worktree first.
  if (!cardMessageId || !targetDs.repoCardMessageId || cardMessageId !== targetDs.repoCardMessageId) {
    logger.warn(
      `[${tag(targetDs)}] Ignoring stale ${repoKey} picker ${cardMessageId ?? 'none'} `
      + `(current=${targetDs.repoCardMessageId ?? 'none'})`,
    );
    return {
      toast: {
        type: 'warning',
        content: t('card.repo.toast_stale_picker', undefined, localeForBot(targetDs.larkAppId)),
      },
    };
  }

  // 权限边界：pendingRepo（首次选 repo 才能 spawn）放行「会话发起人 或 canOperate」，
  // 让本群授权用户能完成自己的首次使用；非 pending 的 mid-session 切换是管理动作，要 canOperate。
  const isSessionOwnerOp = !!operatorOpenId && operatorOpenId === targetDs.session.ownerOpenId;
  const allowRepo = targetDs.pendingRepo
    ? (isSessionOwnerOp || canOperate(targetDs.larkAppId, targetDs.chatId, operatorOpenId))
    : canOperate(targetDs.larkAppId, targetDs.chatId, operatorOpenId);
  if (!allowRepo) {
    logger.info(`Repo card action blocked for ${operatorOpenId} (pending=${targetDs.pendingRepo})`);
    return { toast: { type: 'error', content: t('card.grant.toast_no_repo_perm', undefined, localeForBot(targetDs.larkAppId)) } };
  }

  // Reject a live REMOTE repo/worktree replacement before slug generation or
  // any local/remote Git side effect. First-spawn pendingRepo selections stay
  // recoverable when a synchronous fork failure has already stamped the
  // remote backend.
  if (!targetDs.pendingRepo && isRemoteBackendSession(targetDs)) {
    await sessionReply(rootId, t('cmd.cd.remote_unsupported', undefined, localeForBot(targetDs.larkAppId)));
    logger.warn(`[${tag(targetDs)}] Repo switch refused before Git work: remote session requires explicit close before replacement`);
    return;
  }

  // Resolve the project name from cached scan
  const cached = lastRepoScan.get(targetDs.chatId);
  const project = cached?.find(p => p.path === selectedPath);
  const displayName = project ? `${project.name} (${project.branch})` : selectedPath;
  let selectedWorktreePaths = [selectedPath];
  if (isWorktreeOpen && typeof action?.value?.repo_worktree_paths_json === 'string') {
    try {
      selectedWorktreePaths = stringListFromLarkMultiSelect(JSON.parse(action.value.repo_worktree_paths_json));
    } catch {
      selectedWorktreePaths = [];
    }
    if (selectedWorktreePaths.length === 0) {
      return { toast: { type: 'error', content: t('card.repo.worktree_empty', undefined, localeForBot(targetDs.larkAppId)) } };
    }
  }

  const locTarget = localeForBot(targetDs.larkAppId);

  // Shared commit context for a resolved directory — funnels the dropdown,
  // worktree and manual-entry flows through the same module-level
  // commitRepoSelection (pin dir, then fork pending CLI or close+recreate).
  const commitCtx = { ds: targetDs, rootId, cardMessageId, larkAppId, operatorOpenId, activeSessions, sessionReply };

  if (isWorktreeOpen) {
    return startRepoCardWorktree(commitCtx, selectedWorktreePaths, cached, {
      branch: action?.value?.branch?.trim() || undefined,
      parentPath: action?.value?.parent_path,
    });
  }

  // Plain switch — blocked while a worktree creation/commit is in flight. The
  // worktree commit awaits (Lark replies, prompt prep) after its generation
  // checks; a plain selection interleaving there would double-fork. One lock
  // gates both kinds until the commit settles.
  if (targetDs.worktreeCreating || targetDs.pendingRepoCommitInFlight) {
    return { toast: { type: 'info', content: t('cmd.repo.worktree_in_progress', undefined, locTarget) } };
  }
  await commitRepoSelection(commitCtx, selectedPath, displayName);
}
