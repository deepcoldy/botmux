import { parseAgentAliases, parseAlias, type ConnectorAgent } from './agent-template-selector.js';
import { ensurePlaybookSkill, inspectPlaybookSkill } from '../services/oncall-improvement/playbook-skill.js';
import { resolveEntryAgent, validateEntryAgent } from './resolve-entry-agent.js';
import { getOncallImprovementRuntime, saveOncallImprovementConfig } from '../services/oncall-improvement/runtime.js';
import { SensitiveTargetContentError } from '../services/oncall-improvement/analyzer.js';
import { normalizeOncallSelfImprovementConfig } from '../services/oncall-improvement/policy.js';
import { getStrictOwnerOpenId, ownerUnionIdVerdict } from '../bot-registry.js';
import { modelRemovalObservation, shouldInterruptRemovedModel, type ModelRemovalTarget } from './model-removal-interrupt.js';
import { turnResultBinding, observeTurnResultDelivery } from './turn-result-session.js';
import { recoveryOutcomeView } from './recovery-outcome.js';
import { terminalSessionSuspended } from './terminal-wake-policy.js';
import { freezeBytedcliHostLayout } from './bytedcli-host-layout.js';
import { MachineLarkCredentialError, resolveMachineLarkUserCredential } from '../services/lark-machine-user-credential.js';
import { bytecloudExportBlocked } from './bytedcli-strict-session.js';
import { nativeGatewayAskSnapshots, nativeGatewayAskDecision, nativeGatewaySettledAnswers, type NativeGatewayAskOrigin } from './native-gateway-ask-control.js';
import {
  EXPECTED_CORE_BOOT_HEADER,
  NATIVE_GATEWAY_EXCLUSIVE_ROUTE_PATTERNS,
  NATIVE_GATEWAY_ROUTE_PATTERNS,
  type NativeGatewayAskCallbackResponse,
  type NativeGatewayAsksResponse,
  type NativeGatewayCoreProfileResponse,
  type NativeGatewayProgressResponse,
  type NativeGatewayReminderStateResponse,
  type NativeGatewaySourceIdentity,
  NATIVE_GATEWAY_CLI_SEND_PATTERN,
  type NativeGatewayCliSendResponse,
  type NativeGatewaySendKind,
  type NativeGatewaySendOutcome,
  type NativeGatewaySendSettleResponse,
  type NativeGatewaySendsResponse,
} from './native-gateway-contract.js';
import {
  awaitNativeGatewaySend,
  enqueueNativeGatewaySend,
  pendingNativeGatewaySends,
  settleNativeGatewaySend,
} from './native-gateway-sends.js';
import { applyNativeGatewayCoreProfile } from './native-gateway-core-profile.js';
import { nativeGatewayCoreCredential } from './native-gateway-credential.js';
import { isCoreOnlyProcess, isNativeGatewayCoreProcess } from './runtime-mode.js';
import {projectCoreOnlyReminderState} from './core-only-reminder-state.js';
import { getTerminalAdvertisedPort } from './terminal-url.js';
import { readDurableProcessIdentity } from '../utils/process-identity.js';
import { isFeedGroupSelection, setChatFeedGroup } from '../services/chat-feed-groups.js';
import { readOncallDeploymentEnv } from '../services/oncall-deployment-config.js';
import { loadOncallPresetOptions } from '../services/oncall-preset-options.js';
import { loadOncallGroupTarget, normalizeOncallGroupTarget, readOncallDeploymentConnection, readOncallGroupSettings, saveOncallGroupTarget } from '../services/oncall-group-client.js';
import { readOncallBusinessName, readOncallChoices } from '../services/oncall-platform.js';
import { ModelPinBusyError, modelPinClearError } from './model-pin.js';
import { botModelPins, clearModelPins } from './model-pin-store.js';
import { normalizeCodexProfile, scanCodexProfiles, validateCodexProfile, CodexProfileError } from '../services/codex-profiles.js';
import { REPLY_FOOTER_KEYS, normalizeReplyFooter, type ReplyFooterPreferences } from '../services/reply-footer.js';
import { cliReportsStatuslineQuota } from '../services/statusline-snapshot.js';
import { resumeSuccessMessage } from './resume-result-message.js';
import { boardErrorStatus, type BoardCliRequest, type DecisionBoardService } from './decision-board/service.js';
import {
  SUPERAGENT_EXTERNAL_INBOUND_ROUTE,
  SUPERAGENT_IPC_MAX_BYTES,
  SUPERAGENT_ROUTER_CALLBACK_ROUTE,
  SUPERAGENT_WORKER_DELIVER_ROUTE,
  superAgentErrorStatus,
  type SuperAgentExternalInboundPayload,
  type SuperAgentRouterCallbackPayload,
  type SuperAgentService,
  type SuperAgentWorkerDeliverPayload,
} from './superagent/service.js';
import type { SuperAgentCliRequest } from './superagent/model.js';
import { currentGatewayCallerOpenId } from './gateway-turn-caller.js';
import { hasPendingSessionTurns } from './session-turn-queue.js';
import { authorizeTaskRoutingSessionAction, type TaskRoutingSessionAction } from './task-routing/authority.js';
import {
  truncateTaskSummary,
  type TaskRoutingAttempt,
  type TaskRoutingOutcome,
  type TaskRoutingRecord,
} from './task-routing/model.js';
import {
  TaskRoutingError,
  getTaskRoutingStatus,
  listTaskRoutingHistory,
  preflightTaskRoutingCandidate,
  recommendBotForTask,
  runTaskRouting,
  settleTaskRoutingRecord,
} from './task-routing/service.js';
import { TaskRoutingStore } from '../services/task-routing-store.js';
import { parseOwnerBoardStates } from './decision-board/owner-api.js';
import { BOARD_STATES } from './decision-board/model.js';
import { resolveStewardChat } from './decision-board/steward-chat.js';
import {
  BOARD_HTML_CSP,
  BOARD_UPLOAD_HEADERS,
  BOARD_VIDEO_RANGE_CHUNK,
  boardExplainerMaxBytes,
  boardExplainerTooLargeText,
  boardFileKind,
  isBoardExplainerMime,
  parseByteRange,
} from './decision-board/files.js';
import type { CodexCleanupReleaseTicket } from '../services/codex-cleanup-release.js';
import { botHomeForSessionDataDir, botUsesIsolatedCodexHome, hasReadableHostCodexAgents, hostCodexAgentsPath, hostCodexConfigPath, isolatedCodexAgentsPath, isolatedCodexConfigPath, resyncIsolatedCodexConfig } from '../services/codex-isolated-config.js';
import { readTurnRegistration } from './trigger-registration.js';
import { lookupTurnResultRequest } from './turn-result-routes.js';
import { normalizeCalendarBinding, normalizeCalendarDayType, listWorkCalendars, previewTaskCalendar } from '../services/work-calendar.js';
import { resolveWorkspace } from './workspace-metadata.js';
// src/core/dashboard-ipc-server.ts
import { canOperate, canTalk, shouldSilenceSubstituteHistoryMessage } from '../im/lark/event-dispatcher.js';
import { resolveRunAs, resolveWebhookUserIdentity } from './run-as.js';
import {
  DASHBOARD_SCHEDULE_CREATOR_HEADER,
  dashboardCreatorFromRequest,
  resolveDashboardScheduleCreator,
} from './dashboard-schedule-creator.js';
import {
  DASHBOARD_INITIATOR_SOURCE_HEADER,
  DASHBOARD_INITIATOR_UNION_HEADER,
  WORKFLOW_INITIATOR_PATH,
  initiatorFailureBody,
  resolveDashboardWorkflowInitiator,
  type WorkflowInitiatorResolution,
} from './workflow-initiator.js';
import { createProductionDraftClarifier, registerWorkflowDraftIpcRoutes, workflowDraftService } from './workflow-draft-daemon.js';
import type { DraftClarifier, WorkflowDraftProjects } from '../workflows/v3/draft-service.js';
import { scanMultipleProjects } from '../services/project-scanner.js';
import { parseHandoffCardEvent } from './handoff-card-lifecycle.js';
import { authorizeOwnerlessScheduleCreator, authorizeScheduleOperator } from './schedule-creator-authorization.js';
import { readAllowedUsersResolveCache } from '../utils/allowed-users-cache.js';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { accessSync, constants as fsConstants, createReadStream, existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { hostDnsServers, networkPolicyWarnings, proxyEnvKeys } from './sandbox-network-policy.js';
import { join, resolve as resolvePath } from 'node:path';
import { updateDispatchRegistry } from './dispatch-registry.js';
import { logger } from '../utils/logger.js';
import type { DurableLarkOutboxTarget } from '../services/durable-lark-outbox.js';
import { cliAuthBind, loadDashboardSecret, verifyHmac } from '../dashboard/auth.js';
import { UnsafeHostAuthorityFileError } from '../platform/secure-host-file.js';
import { WORKFLOW_DAEMON_IPC_ROUTE_PREFIX } from '../workflows/v3/daemon-ipc-auth.js';
import { DISPATCH_LAUNCH_IPC_ROUTE_PREFIX } from './dispatch-launch-ipc-auth.js';
import { COLLAB_IPC_ROUTE_PREFIX } from './collab-preflight-ipc.js';
import { V3_SESSION_RUN_MUTATION_ROUTE_PREFIX } from '../workflows/v3/session-relay.js';
import { REPORT_SESSION_RELAY_ROUTE } from './report-session-relay.js';
import { WORKFLOW_NODE_REPORT_ROUTE } from './workflow-node-report.js';
import { DISPATCH_USER_DELIVERY_ROUTE, DISPATCH_USER_MENTION_PREPARE_ROUTE, DISPATCH_USER_MENTION_BIND_ROUTE, SCHEDULE_DELEGATED_ADD_ROUTE, SCHEDULE_MANAGED_MUTATE_ROUTE } from './dispatch-user-delegation.js';
import { DISPATCH_REPORT_CONTINUE_ROUTE, DISPATCH_REPORT_REGISTER_ROUTE } from './dispatch-report-binding.js';
import { listenWithProbe } from '../utils/listen-with-probe.js';
import { dashboardSecretPath } from './dashboard-secret.js';
import {
  MANAGED_ORIGIN_ATTEST_ROUTE,
  MANAGED_ORIGIN_PROOF_DOMAIN,
  MANAGED_ORIGIN_PROOF_TTL_MS,
  isManagedOriginSessionLocation,
  writeManagedOriginAttestationProof,
} from './managed-origin-attestation.js';
import * as sessionStore from '../services/session-store.js';
import { sessionTagSnapshot } from '../services/session-tag.js';
import { applySessionRowCommand } from '../services/session-commands.js';
import { cliSupportsNativeUsage } from '../services/transcript-resolver.js';
import { allowsTaskModelOverride } from './launch-model-capability.js';
import { emitHookEventLocal, parseHookCommand } from '../services/hook-runner.js';
import {
  catalogReasoningEffortsForModel,
  cliModelMayKeepReasoningEffort,
  cliModelSupportsReasoningEffort,
  isBackendVariantCliId,
  isCodexReasoningCliId,
  isConfigurableReasoningCliId,
  isCodexReasoningEffort,
} from '../services/codex-reasoning-effort.js';
import {
  formatClearedRemoteRunnerOptions,
  unsupportedRemoteRunnerModelOptions,
  type RemoteRunnerModelOptions,
} from '../services/remote-runner-model-options.js';
import { isCodexServiceTier, isCodexServiceTierCliId, type CodexServiceTier } from '../services/codex-service-tier.js';
import { catalogExecutableIdentity, loadCodexServiceTierCatalog, validateCodexServiceTier } from '../services/codex-service-tier-catalog.js';
import { detectTtadkCodexCapabilities } from '../services/ttadk-model-catalog.js';
import { botOneShotProbeEnv, sessionNetworkPolicyEnvView } from './session-env-resolve.js';
import { resolvePairedBackendId } from './remote-cli-ids.js';
import {
  botSessionEnvView,
  globalSessionEnvView,
  liveSessionEnvView,
  removeTmuxServerGlobalEnv,
  revealLiveSessionEnvValue,
  revealSessionEnvValue,
  revealTmuxServerEnvValue,
  sessionEnvSessions,
  tmuxServersEnvView,
} from './session-env-host.js';
import { recoverAsyncCompletion, resolveAsyncCompletionSession } from './async-completion-recovery.js';
import * as asyncTriggerStore from '../services/async-trigger-store.js';
import { projectCoreOnlyProgress } from './core-only-progress.js';
import { resolveAsyncTriggerState, decideAsyncOwnership } from '../services/async-trigger-state.js';
import { executionCapacityTerminalForTurn } from '../services/execution-capacity.js';
import { isLoopbackPeer } from '../utils/loopback-peers.js';
import * as scheduleStore from '../services/schedule-store.js';
import type { ScheduleReasoningEffort } from '../services/schedule-store.js';
import { queryScheduleRunLogs } from '../services/schedule-run-log-store.js';
import {
  resolveSchedulePrecondition,
  schedulePreconditionTrustedFilesRoot,
  validateSchedulePreconditionSource,
  type SchedulePreconditionDefinition,
  type SchedulePreconditionSource,
} from '../services/schedule-precondition-store.js';
import {
  assertSchedulePreconditionFilePathTrusted,
  readSchedulePreconditionFile,
  SchedulePreconditionFileError,
} from '../services/schedule-precondition-file.js';
import {
  runSchedulePrecondition,
  SchedulePreconditionError,
} from '../services/schedule-precondition-runner.js';
import * as groupsStore from '../services/groups-store.js';
import * as chatTopNotice from '../im/lark/chat-top-notice.js';
import * as larkClient from '../im/lark/client.js';
import {
  isPlainJsonObject,
  normalizeGroupLarkAppIds,
  parseGroupCreateOptions,
  parseGroupShareLinkRequest,
  parseGroupTopNoticeRequest,
} from './group-ipc-options.js';
import { GROUP_SEND_BODY_MAX_BYTES, parseGroupSendBody, readRequestBoundGroupMessage, sendRequestBoundGroupMessage, sendRequestBoundMessage, type GroupSendInput } from '../services/request-bound-group-send.js';
import { createGroupWithBots, transferGroupOwner } from '../services/group-creator.js';
import * as oncallStore from '../services/oncall-store.js';
import { validateOncallTraceDir } from '../services/oncall-trace.js';
import * as brandStore from '../services/brand-store.js';
import * as sandboxStore from '../services/sandbox-store.js';
import { findForbiddenReadWritePaths, findReadOnlyLauncherMountCovers } from '../services/sandbox-path-guard.js';
import { sandboxBoolValue } from '../adapters/cli/sandbox-mode.js';
import { envSandboxMode, resolveSandboxMode, type SandboxMode } from '../adapters/cli/sandbox-mode.js';
import { resolveLocalSandboxMode, localSandboxApplies } from '../adapters/backend/sandbox.js';
import { backendSandboxCompatibilityError } from '../adapters/backend/session-backend-selector.js';
import { zeroPromptBackendChangeError } from '../services/bot-config-invariants.js';
import * as backendTypeStore from '../services/backend-type-store.js';
import { setGroupIdleClose } from '../services/group-idle-close-store.js';
import { DEFAULT_GROUP_IDLE_CLOSE, parseGroupIdleClose, type GroupIdleCloseSettings } from './group-idle-close.js';
import { setGroupSerialInput } from '../services/group-serial-input-store.js';
import { setCardMode } from '../services/card-mode-store.js';
import { parseGroupSerialInput } from './group-serial-input.js';
import { setGroupDefaultModels } from '../services/group-default-models-store.js';
import { parseGroupDefaultModels } from './group-default-models.js';
import { setChatStreamingCardPin } from '../services/pin-streaming-card-mode-store.js';
import { isValidRiffAgent, isValidRiffBaseUrl, isValidRiffSandboxCluster } from '../adapters/backend/riff-backend.js';
import { probeScratchCapability } from '../adapters/backend/scratch-capability.js';
import { ensureBackendAvailable } from '../services/backend-availability.js';
import type { BackendType } from '../adapters/backend/types.js';
import * as persistentBackend from './persistent-backend.js';
import * as cardPrefsStore from '../services/card-prefs-store.js';
import { REACTION_EMOJI_KEYS, parseReactionEmoji } from './reaction-emoji.js';
import {
  isStreamingCardButtonId,
  normalizeHiddenStreamingCardButtons,
  type StreamingCardButtonId,
} from '../im/lark/streaming-card-buttons.js';
import * as substituteModeStore from '../services/substitute-mode-store.js';
import {
  claimPromptContextAmongTurnsCandidates,
  type PromptKeyCandidate,
} from '../services/prompt-context-store.js';
import { markTypeAheadPromptClaimed } from './type-ahead-prompt-queue.js';
import { createCliAdapterSync } from '../adapters/cli/registry.js';
import { normalizeCliRuntimeConfig, type CliRuntimeConfig } from '../adapters/cli/runtime.js';
import { evaluateReadIsolationGate, qoderReadIsolationRedirectSupported } from '../adapters/cli/read-isolation.js';
import {
  CURRENT_ACTOR_ROUTE,
} from '../cli/current-actor.js';
import {
  CURRENT_EXECUTION_ROUTE,
  CURRENT_EXECUTION_GIT_WEBHOOK_FIELD,
  CURRENT_EXECUTION_CLI_FIELD,
  CURRENT_EXECUTION_ORIGIN_FIELD,
  CURRENT_EXECUTION_SCHEMA,
  CURRENT_EXECUTION_IDENTITY_ROUTE,
  CURRENT_EXECUTION_IDENTITY_SCHEMA,
} from '../cli/current-execution.js';
import { isBytedcliIdentityRegion, isBytedcliOverseasRegion } from '../platform/bytedcli-grant-regions.js';
import { GRANT_WAIT_CAP_MS, PROVIDER_AUTH_REQUEST_ROUTE_BUDGET_MS, GRANT_ROUTE_CLIENT_TIMEOUT_MS } from '../platform/credential-grant-budget.js';
import { resolveDaemonCurrentExecution } from './current-execution.js';
import { configuredCliExecutionMode, sessionCliExecutionInfo } from './cli-execution-mode.js';
import { getDashboardAdminOpenIds, effectiveBotDisplayName } from '../bot-registry.js';
import {
  attestCurrentExecutionLoopbackPeer,
  attestPreDispatchGitPeer,
  currentTurnPeerAttestationStable,
  resolveDaemonCurrentActor,
  resolveLoopbackPeerProcesses,
  type LoopbackPeerResolution,
} from './current-actor-attestation.js';
import {
  PROTECTED_LOOPBACK_ATTESTATION_HEADER,
  verifyProtectedLoopbackProxyAttestation,
} from './protected-loopback-attestation.js';

/** Whether read isolation can actually be ENFORCED for this bot right now — the
 *  SAME gate the worker fail-closes on (adapter support + no wrapperCli + macOS).
 *  The dashboard uses it to disable the toggle and to reject persisting an
 *  unenforceable flag, so flipping it on can never brick the bot's next session
 *  (the worker would otherwise refuse to start). Turning it OFF is always allowed. */
export function readIsolationEnforceableFor(
  cfg: { cliId?: string; cliPathOverride?: string; wrapperCli?: string; cliLaunchMode?: string },
  platform: NodeJS.Platform = process.platform,
): boolean {
  let adapterSupports = false;
  try {
    const adapter = createCliAdapterSync(cfg.cliId as never, cfg.cliPathOverride);
    adapterSupports = adapter.supportsReadIsolation === true
      && qoderReadIsolationRedirectSupported(adapter.id, platform);
  } catch { /* CLI missing / unknown adapter → treat as unenforceable */ }
  return evaluateReadIsolationGate({
    configured: true,
    adapterSupports,
    wrapperCliSet: !!cfg.wrapperCli || !!cfg.cliLaunchMode,
    platform,
    sessionDataDirSet: true,
  }).enabled;
}
function readIsolationEnforceable(larkAppId: string): boolean {
  try { return readIsolationEnforceableFor(getBot(larkAppId).config); } catch { return false; }
}
import * as observedBotsStore from '../services/observed-bots-store.js';
import { getDeploymentIdentity } from '../services/deployment-identity.js';
import * as grantPrefsStore from '../services/grant-prefs-store.js';
import { applyExactChatGrantRequest } from '../services/exact-chat-grant.js';
import { applyTopicLeaseRequest } from '../services/topic-lease-store.js';
import { addAllowedChatGroup, removeAllowedChatGroup } from '../services/grant-store.js';
import { normalizeGrantDurationOption, normalizeGrantQuotaOption } from '../services/grant-policy.js';
import { normalizeBotDescriptions } from '../services/bot-description-schema.js';
import type {
  OpenPlatformDescriptionReadResult,
  OpenPlatformDescriptionUpdateResult,
} from '../services/open-platform-rename.js';
import { findConfigField, applyConfigField, applyPerBotEnvChange, applyBotSessionEnvRequest, coerceConfigValue, setChatFeedbackPolicy, setBotBlockedUsers, removeBlockedUsers, type SetBlockedUsersResult, type ConfigFieldSpec } from '../services/bot-config-store.js';
import { defaultReplyDeliveryFor, effectiveReplyDelivery, supportsTranscriptReplyDeliveryForBot } from './reply-delivery.js';
import { resolveFeedbackTeamId, traceFeedbackPolicyForDelivery, type FeedbackPolicyLayer } from '../services/feedback-policy-resolver.js';
import { isResolvableReviewerEntry, validateReviewerEntries, type FeedbackReviewerWarnings } from '../services/feedback-policy.js';
import { prepareReplyCardNativeThinking, replyCardDispatchAttempt } from './turn-reply-card.js';
import { recordRelayedTurnDelivery, RELAYED_TURN_DELIVERY_MAX_BYTES, RELAYED_TURN_DELIVERY_ROUTE } from './relayed-turn-delivery.js';
import {
  createTurnReplyQuotaTracker,
  openRelayedTurnReplyRequest,
  parseRelayedTurnReplyAuthHeaders,
  recordRelayedTurnReply,
  RELAYED_TURN_REPLY_BODY_TIMEOUT_MS,
  RELAYED_TURN_REPLY_HEADERS,
  RELAYED_TURN_REPLY_MAX_BYTES,
  RELAYED_TURN_REPLY_MAX_IN_FLIGHT,
  RELAYED_TURN_REPLY_MAX_IN_FLIGHT_PER_SESSION,
  RELAYED_TURN_REPLY_ROUTE,
  signRelayedTurnReplyResponse,
  verifyRelayedTurnReplyRequestProof,
  type RelayedTurnReplyKey,
  type RelayedTurnReplyRequestAuth,
} from './relayed-turn-reply.js';
import { FEEDBACK_SEND_LEASE_ROUTE, handleFeedbackSendLeaseRelay } from '../services/feedback-send-lease-relay.js';
import { hasDutyPublishPermission } from '../utils/duty-turn.js';
import { resolveNamespaceLocalPid } from './pid-namespace-peer.js';
import {
  emptyLinkRefExtractionStats,
  LINK_REF_REGISTER_MAX_BODY_BYTES,
  LINK_REF_RESOLVE_MAX_BODY_BYTES,
  parseLinkRefRegistrationBody,
  parseLinkRefResolveBody,
} from './link-ref-ipc.js';
import { getLinkRefRuntime } from '../services/link-ref-runtime.js';
import { globalBuiltinSkillInjectionDefault, resolveSkillInjectionSupport } from '../skills/injection-mode.js';
import { summaryRangeFromBotConfig, updateDashboardSummaryRange } from '../services/summary-range-store.js';
import { config } from '../config.js';
import { readDeferredTopicBinding, writeDeferredTopicBinding } from './deferred-topic-binding.js';
import {
  DEFERRED_TOPIC_CLAIM_MAX_BYTES,
  DEFERRED_TOPIC_CLAIM_ROUTE,
  DeferredTopicClaimRegistry,
  deferredTopicRootFactsFromDetail,
  parseDeferredTopicClaimRequest,
} from './deferred-topic-claim.js';
import { coordinationModeIsPrimary } from '../services/durable-coordination-runtime.js';
import type { DurableConfigScope } from '../services/durable-config-coordinator.js';
import {
  CONFIG_ACTOR_HEADER,
  decodeConfigActorHeader,
  inspectDurableConfig,
  rebindAndReconcileDurableConfig,
  rebindDurableConfigPath,
  reconcileDurableConfig,
  withConfigActor,
} from '../services/durable-config-mutation.js';
import { groupContextSettingsStorePath } from '../services/group-context-settings-store.js';
import { buildSafeInsightConversation, buildSafeInsightOverview, buildSafeInsightReport, buildSafeInsightTurnDetail } from '../services/insight/report.js';
import type { InsightConversationRole, InsightDetail, InsightSeverity, SafeSpanTag } from '../services/insight/types.js';
import { parseSessionTurnsPage, readSessionTurns } from '../services/session-turns.js';
import { readRawConfig, findEntryIndex, requireConfigPath, rmwBotEntry } from '../services/config-store.js';
import {
  findQuotaFallbackCycle,
  normalizeQuotaFallbackBotConfig,
  type QuotaFallbackBotConfig,
} from '../services/quota-fallback.js';
import { normalizeQuotaFallbackChainConfig, QUOTA_FALLBACK_NOTICES } from '../services/quota-fallback-chain.js';
import { setDefaultLocale, localeForBot, t } from '../i18n/index.js';
import { isLocale, type Locale } from '../i18n/types.js';
import { globalConfigPath, readGlobalConfig, isDispatchTaskTreeCardEnabled, isWorkflowFeatureEnabled, workflowNodeExecutorMode, repoPickerScanOptions } from '../global-config.js';
import { archiveCodexForCleanup, codexCleanupArchiveEnabled } from '../services/codex-cleanup-archive.js';
import {
  clearChatReplyMode,
  getChatReplyModeState,
  isChatReplyModeInheritArg,
  normalizeChatReplyMode,
  normalizeGroupMentionMode,
  resolveGroupMentionMode,
  setChatMentionMode,
  setChatReplyMode,
  type ChatReplyMode,
} from '../services/chat-reply-mode-store.js';

import * as chatFirstSeenStore from '../services/chat-first-seen-store.js';
import * as scheduler from './scheduler.js';
import {
  createTaskWithOptionalPrecondition,
  removeTaskWithPrecondition,
  toggleTaskDeliveryWithPrecondition,
  updateTaskWithOptionalPrecondition,
  type SchedulePreconditionMutation,
} from './schedule-precondition-config.js';
import { listActiveSessions, findActiveBySessionId, currentCaptureIdentity, closeSession, closeSessionForBackgroundCleanup, getActiveSessionsRegistry, transferSession, deliverWriteLinkCardToOwners, forkWorker, suspendWorker, suspendWorkerAsync, clearPromptInjectionResumeForExternalSuspend, killWorker, requestSessionRestart, isSessionRestartInFlight, getDaemonSessionUsageSnapshot, getDaemonReplyCardUsageSnapshot, getDaemonReplyCardRenderSnapshot, refreshStreamingCardUsage, sessionSupportsWebTerminal, sendWorkerSessionInput, interruptExactWorkerTurn, isSessionTransferring, mojoCloseResidualForRow, getDaemonBootId, CARD_POSTING_SENTINEL, ensureReadonlyTaskContinuationAttached, isSessionEffortChangeInFlight, scheduleActiveRuntimePatch, scheduleStreamingCardTitlePatch, updateHandoffLiveCard, isSessionLifecycleInFlight, hasPendingOrdinaryImDelivery, hasUnacceptedCliInput, manualSuspendWaits, queueManualSuspend, identityStorageModelForDaemonSession, identityDecisionConflict, identityModelRefusalReason, dshRuntimeForSession, resumeProbeEnvForSession } from './worker-pool.js';
import { dismissSessionGroup, type DismissResult } from './dismiss-command.js';
import { cleanupDismissWorktrees } from './worktree-cleanup-run.js';
import { sameMergedTurnGroup } from './turn-absorption-state.js';
import {
  awaitReadonlyTaskContinuationUser,
  cancelReadonlyTaskContinuationExplicit,
  startReadonlyTaskContinuation,
} from '../services/readonly-task-continuation.js';
import { findOnlineDaemon, listOnlineDaemons } from '../utils/daemon-discovery.js';
import { ensureBotChatGrantMatrix } from '../cli/exact-chat-grant-client.js';
import { loadDaemonIpcSecret } from './daemon-ipc-auth.js';
import { HOST_POST_MAX_BODY_BYTES, HOST_POST_PATH, hostPostContent, hostPostRequest } from './host-post-request.js';
import type { DraftLaunchDeps } from '../workflows/v3/draft-launch.js';
import { isProcessAlive, isSessionStopped } from './session-liveness.js';
import { isWithinScratchPruneGrace, sessionListDisposition } from '../cli/session-list-liveness.js';
import { isRemoteBackendType, isRemoteCliId, isSuspendableBackendType } from './persistent-backend.js';
import { updateMessage, sendUserMessage, sendEphemeralCard, isCurrentBotInChat, lookupMessageChatId } from '../im/lark/client.js';
import { deliverAuthLink, authLinkCard, AuthLinkWriteCancelledError, type AuthLinkDelivery } from './auth-link-delivery.js';
import { outOfRangeEscalation } from './auth-link-escalation.js';
import { requestBytedcliActorAuthorization } from './bytedcli-actor-authorization.js';
import { AUTH_PROVIDERS, PROVIDER_LABEL, deliverProviderLink, meegoLoginCommand, platformAuthLink, requestProviderAuth, type AuthProvider, type ProviderAuthResult } from './provider-auth-request.js';
import { meegoAuthorizationContinuation } from './meego-authorization-continuation.js';
import { sharedLoginConsented, sharedLoginDeclined } from '../services/shared-login-consent.js';
import { sharedLoginConsentCard } from '../im/lark/shared-login-consent-card.js';
import { extractLarkBusinessCode } from '../im/lark/lark-errors.js';
import { confirmMeegoLoginLinkDelivery, requestMeegoLogin } from '../services/meego-auth.js';
import { MEEGO_TENANTS, type MeegoTenant } from '../services/bytedcli-home.js';
import { completeBytedcliLogin, describeBytedcliAuth, pendingBytedcliChallenge, startBytedcliLogin } from '../services/bytedcli-auth.js';
import { safeRequirementUrl } from './dispatch-task-tree.js';
import { createDispatchTaskTreeCards, isTaskTreeCardGone, type TaskTreeOrchestrator } from '../services/dispatch-task-tree-card.js';
import { isBotTaskProgressEnabled } from './task-progress-display.js';
import { listDispatchTreeSessionRows } from '../services/dispatch-task-tree-sessions.js';
import { knownBotAppIds } from '../services/known-bot-app-ids.js';
import { deleteMessage, urgentMessage, getChatMode, getChatModeStrict, replyMessage, sendMessage, resolveUnionIdFromOpenId, resolveTargetAppOpenId, listChatMessagesUntil, getUserProfile, getUserProfileStrict, resolveAllowedUsersWithMap, getMessageThreadId, getMessageDetail } from '../im/lark/client.js';
import { fillNativeTopicId, isNativeTopicId } from './native-topic-id.js';
import { parseProjectCoordinatorAction } from '../services/project-coordinator.js';
import { createGroupMessageRecallService } from '../services/group-message-recall-lark.js';
import { GroupRecallError } from '../services/group-message-recall.js';
import { projectCoordinator } from '../services/project-coordinator-runtime.js';
import { readProjectGroup } from '../services/project-group-store.js';
import { writeGroupCollaborationMode } from '../services/group-collaboration-mode-store.js';
import {
  canHumanOperateBot,
  claimOwnerlessProjectSource,
  getProjectAttachmentSource,
  localClaimOwnerlessProjectSource,
  localProjectAttachmentSource,
  projectHumanCallerKey,
  projectSessionOwnerKey,
  projectWorkstreamAttachments,
  resolveSourceBotDisplayName,
  setProjectWorkstreamPool,
  type ClaimOwnerlessProjectSourceInput,
} from '../services/project-workstream-runtime.js';
import {
  isDirectHumanTurnCaller,
  isProjectWorkstreamForbiddenError,
  issueProjectSourceGrant,
  projectWorkstreamErrorHint,
  verifyProjectSourceGrant,
} from '../services/project-workstream-authority.js';
import { readProjectAttachmentRecord } from '../services/project-workstream-attachments.js';
import { deriveImportWorkstreamTitle } from '../im/lark/project-import-card.js';
import {
  configureProjectImportCardHostHooks,
  publishOrRefreshProjectImportCard,
  refreshProjectImportCardOnRename,
  refreshProjectImportCardsForChat,
  settleProjectImportCardOnAttach,
} from '../services/project-import-card-runtime.js';
import { loadOrCreateDispatchReportBindingSecret } from './dispatch-report-binding.js';
import { dispatchCallerFromReply } from './dispatch-user-delegation.js';
import { projectImportSnapshotFromSource } from '../services/project-import-snapshot.js';
import { projectImportOperationId, UNINITIALIZED_PROJECT_GENERATION } from '../services/project-import-notifications.js';
import { effectiveProjectImportPolicy } from './project-session-association-events.js';
import { createHash } from 'node:crypto';
import {
  evaluateProjectDispatchPolicy,
  readGroupCollaborationMode,
} from '../services/group-collaboration-mode-store.js';
import { publishNativeTopicLinkPatchForSession } from './session-activity.js';
import { resolveMergedCardContent, messageMentionsBot } from '../im/lark/message-parser.js';
import { createHeadlessSession, resumeSession, spawnDashboardSession, activateQueuedSession, closeCliMismatchedSessionsForBot, expandHome, getProjectScanDirsForBot, getSessionWorkingDir } from './session-manager.js';
import { reconcileResumedStreamingCard } from './resume-streaming-card.js';
import { buildRestartStatusCard, restartStatusCardNotifier } from './restart-status-card.js';
import type { RestartObserver } from './restart-coordinator.js';

import { parseSpawnRequest } from './session-create.js';
import { DASHBOARD_IMAGE_JSON_LIMIT, cleanupMaterializedDashboardImages, materializeDashboardImages } from './dashboard-images.js';
import { getCliDisplayName } from '../im/lark/card-builder.js';
import {
  APP_SLASH_COMMAND_READ_SCOPE,
  APP_SLASH_COMMAND_WRITE_SCOPE,
  appSlashCommandErrorMessage,
  buildAppSlashCommandCatalog,
  classifyAppSlashCommandReport,
  classifyAppSlashCommandUnavailable,
  deleteAppSlashCommand,
  inspectAppSlashCommands,
  syncAppSlashCommand,
  syncAppSlashCommands,
  unknownAppSlashCommandSnapshot,
  type AppSlashCommandSpec,
  type AppSlashCommandSyncResult,
  type AppSlashCommandUnavailable,
} from '../im/lark/app-slash-commands.js';
import { pluginCommandGateway } from './plugins/commands/runtime.js';
import { buildScopeDeepLink } from '../setup/verify-permissions.js';
import { sessionConfiguredRuntimeDisplayName } from './cli-runtime-display.js';
import { locateLimiter } from './dashboard-locate.js';
import { DEFAULT_SESSION_OWNER_REMINDER } from './session-owner-reminder.js';
import { DEFAULT_LONG_TASK_REMINDER } from '../services/long-task-reminder-policy.js';
import { updateLongTaskReminderConfig } from '../services/long-task-reminder-config-store.js';
import { updateSessionTagConfig } from '../services/session-tag-config-store.js';
import {
  selectIdleSuspendCandidates,
  suspendSelectedIdleCandidatesAfterTurnDrain,
  sweepIdleWorkersByAgeAfterTurnDrain,
} from './idle-worker-sweeper.js';
import { parseTmuxSwitchSuspendRequest, selectTmuxSwitchCandidates } from './tmux-switch-candidates.js';
import { updateSessionOwnerReminderConfig } from '../services/session-owner-reminder-config-store.js';
import { sendSessionOwnerThreadNotification } from '../services/session-owner-notification.js';
import { matchesExpectedSessionLocateScope, type SessionLocateExpectedScope } from './session-locate-guard.js';
import { WorkspaceRecycleRuntime, type RecycleAction } from './workspace-recycle-runtime.js';
import { validateRecycleRequest } from './workspace-recycle-journal.js';
import { buildTerminalUrl } from './terminal-url.js';
import { dashboardEventBus } from './dashboard-events.js';
import { validateWorkingDir } from './working-dir.js';
import { cliSupportsConfigDir, normalizeCliConfigDir } from './cli-config-dir.js';
import {
  getDocSubscription,
  listAllDocSubscriptions,
  putDocSubscription,
  removeDocSubscription,
  setCommentTriggerMode,
  setDocCommentPollCursor,
  docWatchAnchor,
  isDocNativeWatchSubscription,
  isPollingDocTriggerMode,
  type CommentTriggerMode,
  type DocSubscription,
} from '../services/doc-subs-store.js';
import { fetchDocTitle, resolveDocFile, unsubscribeDocFile } from '../im/lark/doc-comment.js';
import { isValidRoleChatId, isRoleCompositionMode, resolveRole, resolveRoleFile, readRoleFileStrict, writeRoleFile, writeRoleComposition, RoleContentRequiredError, deleteRoleFile, readRoleInjectMode, writeRoleInjectMode, deleteRoleMeta, readRoleDispatchCompletionEnabled, writeRoleDispatchCompletionEnabled, readRoleReplyPrivately, writeRoleReplyPrivately, readRolePrivateReplyNotice, writeRolePrivateReplyNotice, type RoleInjectMode } from './role-resolver.js';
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
import {
  settleAsyncDeferredLaunchFailure,
  settleFreshAsyncMemoryRejection,
  triggerSessionTurn,
} from './trigger-session.js';
import { validateTriggerRequest, type TriggerResponse } from '../services/trigger-types.js';
import {
  listHeadlessSessions,
  readHeadlessSession,
  updateHeadlessSession,
  headlessChatId,
  isHeadlessId,
  deleteHeadlessSession,
  type HeadlessSessionRecord,
} from '../services/headless-session-store.js';
import { isTtadkWrapper, resolveCliSelection, selectionKeyForBot } from '../setup/cli-selection.js';
import { authorizeClaudeModelWrite } from '../services/claude-replace-policy.js';
import { type CliAvailabilityProbe } from '../setup/cli-availability.js';
import { agentSaveProbePlan, probeAgentSaveAvailability, resolveAgentSaveSelection, AgentSaveProbeError } from '../dashboard/agent-save-probe.js';
import { resolveBotCodexRpcInput } from '../services/codex-rpc-input-policy.js';
import {
  handleSessionHistoryGet,
  handleSessionHistoryMediaGet,
  handleSessionHistoryMergeForwardGet,
  handleSessionHistoryReactionsGet,
  type SessionHistoryRouteDeps,
} from '../dashboard/session-history-structured.js';
import {
  handleImUserBridgeStatusRequest,
  handleImUserBridgeMembersRequest,
  handleReactAsUserRequest,
  handleSendAsUserRequest,
} from '../dashboard/im-user-bridge-api.js';
import {
  validateCodexAppManagedSendOrigin,
} from '../utils/codex-app-dispatch-ledger.js';
import { tryWithBotTurnMutation, withBotTurnAdmission, withBotTurnMutation } from './bot-turn-mutation-gate.js';
import {
  SESSION_WAKE_DEADLINE_HEADER,
  sessionWakeAcquireTimeoutMs,
} from './session-wake-deadline.js';
import {
  hasNonActivationSessionMutationOwnership,
  hasProtectedSessionMutationOwnership,
  protectedSessionMutationReasons,
} from './session-mutation-guard.js';
import { getAskSnapshot, listPendingAsks, submitAskFromDesktop } from './ask-broker.js';
import { isHookPermissionAsk, PERMISSION_ALLOW_ALWAYS_KEY, permissionAnswerAllowsAlways } from './ask-hook/types.js';
import { setBotAutoApprovePermissionRequests } from '../services/permission-auto-approve-store.js';
import { getGlobalMessageListenerConfig, getGroupMessageListenerMode, getMessageListenerConfig, hasUntrustedPrecheckField, messageListenerConfigFromUpdate, sanitizeMessageListenerUpdate, saveCustomGroupMessageListener, updateGlobalMessageListenerConfig, updateGroupMessageListenerMode, updateMessageListenerConfig, validateMessageListenerUpdate } from '../services/message-listener-store.js';
import { getCommandTriggerConfig, setCommandTriggerChatEnabled, updateCommandTriggerConfig } from '../services/command-trigger-store.js';
import { reservedCommandKind } from '../services/command-trigger.js';
import { resolvePassthroughCommands } from './command-handler.js';
import { normalizeTriggerCommand } from '../services/command-trigger-normalize.js';
import {
  MAX_MESSAGE_LISTENER_PROMPT_BYTES,
  normalizeMessageListenerPreviewLimit,
  evaluateMessageListenerWithDocumentTitles,
  buildListenerBotAppIdToOpenId,
  collectListenerBotAppIds,
  resolveListenerSenderIdentity,
  renderMessageListenerInstruction,
  resolveEffectiveMessageListener,
  listenerMessageRawContent,
  type MessageListenerPreviewMatch,
} from '../services/message-listener.js';
import {
  createMessageListenerRunPreview,
  createMessageListenerRunPreviewTurnId,
  getMessageListenerRunPreview,
  markMessageListenerRunPreviewFailed,
  markMessageListenerRunPreviewTriggered,
} from '../services/message-listener-run-preview-store.js';
import { classifyListenerMessage } from '../services/message-listener-preflight.js';
import { supportsListenerPreflight } from '../services/message-listener-preflight-config.js';
import { listChatMemberDisplays } from '../services/groups-store.js';

const MESSAGE_LISTENER_PREVIEW_WINDOW_MS = 24 * 60 * 60 * 1000;
import {
  SUPERVISOR_SHUTDOWN_ROUTE,
  isExactSupervisorShutdownRequest,
  type SupervisorShutdownIdentity,
} from './supervisor-shutdown-ipc.js';

let exactChatGrantHandler: typeof applyExactChatGrantRequest = applyExactChatGrantRequest;
/** Test seam: replace the exact-grant service without touching live Feishu/config state. */
export function setExactChatGrantHandler(handler: typeof applyExactChatGrantRequest | null): void {
  exactChatGrantHandler = handler ?? applyExactChatGrantRequest;
}
let topicLeaseHandler: typeof applyTopicLeaseRequest = applyTopicLeaseRequest;
/** Test seam: replace the topic-lease service without touching live SQLite state. */
export function setTopicLeaseHandler(handler: typeof applyTopicLeaseRequest | null): void {
  topicLeaseHandler = handler ?? applyTopicLeaseRequest;
}
// 机器人真·改名 renamer，由 daemon 启动时注册（开放平台自动化 + daemon 侧
// botName/descriptor/bots-info 同步都在 daemon 的闭包里做）。未注册（测试环境）
// 时 PUT /api/bot-rename 降级为仅改 displayName。
export type BotRenameOutcome =
  | { ok: true; name: string; displayName?: string | null; localSyncError?: string }
  | { ok: false; reason: string; message: string };
let botRenamer: ((newName: string) => Promise<BotRenameOutcome>) | null = null;
export function setBotRenamer(fn: ((newName: string) => Promise<BotRenameOutcome>) | null): void {
  botRenamer = fn;
}
// 机器人真·改头像，注册方式同 renamer（开放平台自动化 + daemon 侧
// botAvatarUrl/descriptor/bots-info 同步在 daemon 闭包里做）。头像没有
// botmux 侧的本地等价物，失败不降级，把结构化原因原样返回给前端。
export type BotAvatarOutcome =
  | { ok: true; avatarUrl: string; versionId?: string }
  | { ok: false; reason: string; message: string };
let botAvatarChanger: ((image: Buffer) => Promise<BotAvatarOutcome>) | null = null;
export function setBotAvatarChanger(fn: ((image: Buffer) => Promise<BotAvatarOutcome>) | null): void {
  botAvatarChanger = fn;
}
// 机器人多语言名片描述读/写，注册方式同 renamer / avatar（开放平台自动化在
// daemon 闭包里做）。描述没有 botmux 侧的本地等价物，失败不降级，把结构化原因
// 原样返回给前端。API-only bot 不注册该 manager（无飞书应用可改）。
export type BotDescriptionManager = {
  read: () => Promise<OpenPlatformDescriptionReadResult>;
  update: (descriptions: Record<string, string>) => Promise<OpenPlatformDescriptionUpdateResult>;
};
let botDescriptionManager: BotDescriptionManager | null = null;
export function setBotDescriptionManager(manager: BotDescriptionManager | null): void {
  botDescriptionManager = manager;
}

type SupervisorShutdownRegistration = SupervisorShutdownIdentity & {
  shutdown: () => Promise<void>;
};
let supervisorShutdownRegistration: SupervisorShutdownRegistration | null = null;
export function setSupervisorShutdownHandler(
  registration: SupervisorShutdownRegistration | null,
): void {
  supervisorShutdownRegistration = registration;
}

let crossPrincipalInterruptionDisableHandler: (() => number | Promise<number>) | null = null;
/** Daemon-owned runtime cleanup for the persisted XPI feature switch. */
export function setCrossPrincipalInterruptionDisableHandler(
  handler: (() => number | Promise<number>) | null,
): void {
  crossPrincipalInterruptionDisableHandler = handler;
}

export interface DurableSessionSendRequest {
  daemonSession: DaemonSession;
  turnId: string;
  /** Captured before async delivery from the exact scheduled live origin. */
  frozenScheduledTurnId?: string;
  target: DurableLarkOutboxTarget;
  content: string;
  msgType: string;
  providerUuid: string;
  hookContext?: Record<string, unknown>;
}

export type DurableSessionSendResult =
  | { kind: 'delivered'; messageId: string }
  | { kind: 'ambiguous'; error: string };

let durableSessionSendHandler: ((
  request: DurableSessionSendRequest,
) => Promise<DurableSessionSendResult>) | null = null;

export function setDurableSessionSendHandler(
  handler: ((request: DurableSessionSendRequest) => Promise<DurableSessionSendResult>) | null,
): void {
  durableSessionSendHandler = handler;
}

export interface DurableSessionLifecycleRequest {
  sessionId: string;
  action: 'close' | 'resume';
  /** 可选 canonical 路由锚点；用于本地副本已没有 Session 行的故障收口。 */
  rootId?: string;
}

export type DurableSessionLifecycleResult =
  | { ok: true; outcome: 'closed' | 'active'; alreadyClosed?: boolean }
  | {
      ok: true;
      outcome: 'closed_with_residual';
      residual: { reason?: string; taskId?: string };
      alreadyClosed?: boolean;
    }
  | { ok: true; outcome: 'closing'; pending: true; operationId: string }
  | { ok: false; error: string };

let durableSessionLifecycleHandler: ((
  request: DurableSessionLifecycleRequest,
) => Promise<DurableSessionLifecycleResult>) | null = null;

export function setDurableSessionLifecycleHandler(
  handler: ((request: DurableSessionLifecycleRequest) => Promise<DurableSessionLifecycleResult>) | null,
): void {
  durableSessionLifecycleHandler = handler;
}

let durableSessionListHandler: (() => Promise<Session[]>) | null = null;

export function setDurableSessionListHandler(
  handler: (() => Promise<Session[]>) | null,
): void {
  durableSessionListHandler = handler;
}
import {
  composeRowFromActive,
  composeRowFromClosed,
  composeRowFromPersistedActive,
  feishuChatLink,
  bulkDashboardRowOptions,
  type DashboardRowOptions,
  setBotName as setRowsBotName,
  getBotName,
  type SessionRow,
} from './dashboard-rows.js';
import { projectRememberedSessionUsage } from './dashboard-usage-patch.js';
import { attachSessionTaskStatus, includesSessionTaskStatus } from '../dashboard/session-task-status-include.js';
import { resolveCleanupHours } from '../dashboard/auto-cleanup.js';
import { isDormantCleanupCandidate, isIdleCleanupCandidate } from '../dashboard/session-cleanup.js';
import { getBotBrand, getBot, getBotClient, getBotUploadClient, getBotOpenId, getOwnerOpenId, getLoadedConfigProvenance, loadBotConfigs, findOncallChat, listOncallChats, effectiveDefaultWorkingDir, readBotSkillPolicy, getBotTuiSlashAllow, reloadBotOpenApiBaseUrl, updateBotNativeSubagentRuntime, MAX_TURN_TIMEOUT_MS, normalizeDshProfile, LarkTransportDisabledError, type BotConfig, type NativeSubagentRuntimeConfigState, type UsageDisplayMode, type MessageListenerConfig } from '../bot-registry.js';
import {
  HOSTED_LARK_CARD_EVENT_TYPE,
  HOSTED_LARK_DELIVERY_IPC_PATH,
  HOSTED_LARK_IMAGE_UPLOAD_IPC_PATH,
  HOSTED_LARK_TURN_PROOF_INVALID_HEADER,
  HostedLarkDeliveryError,
  hostedCardResponse,
  parseHostedLarkEnvelope,
} from '../im/lark/hosted/hosted-delivery.js';
import { deliverHostedLarkEnvelope } from '../im/lark/transport/hosted-connection.js';
import { generateAuthUrl, tryHandleCallbackUrl, getFeedGroupAuthStatus, isUsableOpenId, listAuthorizedUsers, FEED_GROUP_OAUTH_SCOPES, requestUserAuthorization, checkUserTokenScopes, type UserAuthorizationPollResult } from '../utils/user-token.js';
import { describeMissingUserScopes, type AppVersionReviewLookup } from '../utils/lark-app-version.js';
import { queryTriggerUserAuthStatus } from '../services/trigger-user-auth-status.js';
import { listConfiguredAuthorizationUsers, revokePlatformAuthorizationUser, PlatformAuthorizationError } from '../services/platform-authorization-users.js';
import { readPluginBytedcliOperationPresets } from './plugins/bytedcli-operation-presets.js';
import { BytedcliCommandDiscoveryError } from './bytedcli-command-discovery.js';
import { applyPluginBytedcliOperationPreset } from '../services/bytedcli-operation-preset-store.js';
import { revokeTriggerUserAuth } from '../services/revoke-trigger-user-auth.js';
import { tokenStoreProtection, triggerUserAuthApplies, larkUserNative, credentialSourceOf, capabilityOn, capabilitiesOf, IDENTITY_ROUTE_TOOLS, TRIGGER_USER_AUTH_TOOLS, type IdentityRouteTool, type TriggerUserAuthConfig, type TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import { platformCredentialsUrl } from '../platform/credential-grant-client.js';
import { scanCredentialBearingMcpServers, credentialBearingMcpAdvisory } from '../services/credential-bearing-mcp.js';
import { clampSessionTagName, defaultSessionTagName } from '../services/feed-group-tagger.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';
import { getIdentity, resolveVerifiedUserIdentity } from '../im/lark/identity-cache.js';
import { isValidLarkScopeSyntax } from '../utils/lark-scope-catalog.js';
import { unknownLarkUserScopes } from './lark-user-scope-validation.js';
import { missingManagedToolsAdvisory, clearSessionIdentity, recallProvenIdentityContent, recallProvenIdentitySnapshot, refreshSessionIdentity, renderIdentityEnv, sessionIdentityMaterialPresent } from './cli-identity.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';
import { renderWebhookToolCredential, webhookGitPreDispatchProcesses } from './webhook-tool-credential.js';
import { webhookCredentialProofHeader, webhookChatScopeHeader, isWebhookChatScope } from '../platform/webhook-user.js';
import { parseEntryAgent, type EntryAgent } from './entry-agent.js';
import { assertEntryAgentBackend } from './opening-backend.js';
import { allowsPersonalIdentityForTurn, isRunAsTurnId, isUnattendedIdentityTurnId, isWebhookCredentialTurn } from './workflow-event-turn.js';
import {
  decideOwnerFallback,
  onlyOwnerSpoke,
  ownerActorTurnFallsBack,
  ownerFallbackAuditLine,
  ownerFallbackOriginStillHolds,
  ownerFallbackPolicy,
  ownerFallbackRefusalText,
  ownerNotAuthorizedText,
  principalIsBot,
  scheduledTaskPersonOf,
  type OwnerFallbackLookups,
  type OwnerFallbackReason,
} from './lark-user-owner-fallback.js';
import {
  botActorOwnerAuditLine,
  hasConfiguredBotOwnerAttestation,
  resolveConfiguredBotOwnerActor,
  sameVerifiedBotActorOwner,
  type VerifiedBotActorOwner,
} from './bot-actor-owner-actor.js';
import { pickTurnReplyTarget, registryCrossChatHumanSender } from './reply-target.js';
import { isExternalTriggerTurn, isExternallySubmittedTriggerSource } from './turn-origin.js';
import { resolveDispatchUser } from './dispatch-user-delegation.js';
import {
  resolveRegisteredBackgroundContext,
  backgroundContextStillValid,
  registerScheduledBackgroundExecution,
  revokeScheduledBackgroundExecution,
  BACKGROUND_REGISTRATION_ROUTE, BACKGROUND_REVOKE_ROUTE,
  resolveDetachedScheduledExecutionIdentity,
} from './detached-scheduled-identity.js';
import { noteSenderUnionId } from './platform-credential-source.js';
import { larkToolBindingPath, readLarkToolBinding } from './lark-tool-binding.js';
import { larkBotDocumentDeliveryEnabled } from './lark-document-delivery-policy.js';
import { LarkDocumentDeliveryStore, documentDigest, nativeDocument, type LarkDocumentRequest } from './lark-document-delivery-store.js';
import { parseScheduledTurnId, assertScheduledAuthorityCurrent } from './scheduled-turn-provenance.js';
import { scheduledTaskRunAs } from './schedule-run-as.js';
import { LARK_DOCUMENT_ROUTE_TIMEOUT_MS, LarkDocumentDeadline } from './lark-document-budget.js';
import { deliverLarkDocument, finalizeLarkDocumentDelivery, executeTrackedLarkDocument } from './lark-document-delivery.js';
import { resolveLarkDocumentRecipient } from './lark-document-recipient.js';
import { executeHostLarkDocument, transferLarkDocumentOwner, verifyLarkDocumentOwner } from './lark-document-executor.js';
import { larkDocumentId, validateLarkDocumentRequest, LARK_DOCUMENT_REQUEST_LIMIT } from './lark-document-command.js';
import { sessionAuthRequests } from './session-auth-requests.js';
import { chooseTurnSpeaker, governedSpeakers } from './turn-speakers.js';
import { resolveUserToken } from '../utils/user-token.js';
import { currentLarkToolDelegation, getLarkToolDelegation } from './lark-tool-delegation.js';
import { capabilityOfTool, bytecloudBrokerEnabled } from './identity-policy.js';
import { BYTEDCLI_EXEC_ROUTE } from '../cli/bytedcli-exec-protocol.js';
import { resolveProtectedExecutionPeer } from './bytedcli-protected-loopback.js';
import { createProductionBytedcliBroker, type BytedcliBroker, type BytedcliHostLayout } from './bytedcli-broker.js';
import { bytedcliSessionWasStrict, markBytedcliStrictSession } from './bytedcli-broker-containment.js';
import { resolveVerifiedUserIdentityByUnionId } from '../im/lark/identity-cache.js';
import { activePlatformCredentialBindingKey, reasonTag, platformAuthorizeUrl } from './platform-credential-source.js';
import { platformLarkAuthorization, refreshPlatformLarkGrant } from './platform-lark-identity-renewal.js';
import { askPlatformToAuthorize, type PlatformAuthorizationRequestResult } from './platform-authorization-request.js';
import { hasReason, PLATFORM_WILL_NOT_ISSUE_REASONS } from './refusal-reasons.js';
import { requestUnattendedAuthorization, noticeUnattendedLapse, clearUnattendedLapse, definitelyNotAuthorized, missingAuthorizationEntries, privateNoticeSender, privateCardSender, unattendedTask, unattendedRefusalText, type UnattendedNoticeOutcome, type UnattendedProvider } from './capability-authorization.js';
import { publishDelegationRefusal, adoptLocalBytedcliAuthorization, refreshExpiredPlatformBytedcli, hasExpiredPlatformBitscliCredential, retryMissingRegionalGrant, retryTransientTurnIdentity, awaitTurnIdentityPublication } from './turn-cli-identity.js';
import { boundLarkPlatformPolicy, platformAuthRequestRedirect, resolveBoundLarkUserCredential } from './lark-tool-platform-credential.js';
import type { ReplyStyleConfig } from '../im/lark/reply-card-style.js';
import {
  ASK_OPTION_LAYOUT_REQUEST_MAX_BYTES,
  isAskOptionLayout,
  normalizeAskOptionLayout,
  type AskOptionLayout,
} from '../im/lark/ask-option-layout.js';
import {
  normalizeSparseReplyStyleConfig,
  REPLY_STYLE_REQUEST_MAX_BYTES,
} from '../dashboard/reply-style.js';
import { normalizeKanbanColumn, normalizeKanbanPosition, normalizeSessionTitle } from './session-board.js';
import { validateSlashInjection } from './slash-inject.js';
import { validateRoleLibraryPath } from './role-library.js';
import { repinSessionWorkingDir } from './session-cwd.js';
import { isolatedDispatchOutputSinkAllowed } from './dispatch-output-sink.js';
import { authorizeSessionScopedIpc } from './daemon-ipc-session-auth.js';
import {
  NATIVE_SUBAGENT_RUNTIME_IPC_HEADERS,
  NATIVE_SUBAGENT_RUNTIME_RESPONSE_PROOF_TTL_MS,
  createNativeSubagentRuntimeNonceStore,
  type NativeSubagentRuntimeNonceStore,
  nativeSubagentRuntimeHostRequestNonce,
  nativeSubagentRuntimeRequestNonce,
  signNativeSubagentRuntimeResponse,
  verifyNativeSubagentRuntimeCapabilityRequest,
  writeNativeSubagentRuntimeResponseProof,
} from './native-subagent-runtime-ipc-auth.js';
import { normalizeNativeSubagentRuntimePolicy } from '../services/native-subagent-runtime-policy.js';
import {
  normalizeTraexAutoModelConfig,
  strongestTraexPreflightReasoningEffort,
  TRAEX_AUTO_MODEL_ID,
} from '../services/traex-auto-model.js';
import { detectModelCapabilitiesViaExec } from '../adapters/cli/model-catalog-json.js';
import { normalizeSessionTitleSource, updateSessionTitle } from './session-title.js';
import { requestAgentSessionRename } from './session-rename.js';
import {
  isPreviewLoopbackHost,
  isPreviewPort,
  previewBackendSupported,
  probeSessionPreviewTarget,
  sessionPreviewDescriptor,
} from './session-preview.js';
import { clearSessionPreviewTarget } from './session-preview-registry.js';
import { ChatRenameCooldown, chatRenameSerialQueue, normalizeLarkChatName } from './chat-rename.js';
import { isSilentMessageListenerSession } from './message-listener-silence.js';
import { executeChatRename } from './chat-rename-operation.js';
import { authorizeHumanManager } from './human-manager-authorization.js';
import { planChatManagerMutation } from './lead-only.js';
import { changeChatManager, getChatManagerStatus, setChatManagerLeadOnly } from '../services/chat-manager.js';
import type { DaemonToWorker, ScheduledTask, ParsedSchedule, ScheduleExecutionPosition, Session, WorkerToDaemon } from '../types.js';
import { sessionAnchorId, isHttpVirtualSession, isHeadlessSessionChatId, larkTransportEnabled, type DaemonSession } from './types.js';
import { OBSERVE_TERMINAL_TAIL_ROUTE } from '../services/observe-terminal-tail-ipc.js';
import { parseObserveTailLines } from '../services/observe-terminal-tail.js';
import { readWorkerObserveTerminalTail } from './worker-pool.js';
import { isRemoteBackendSession, persistentBackendTargetForSession, probePersistentBackendTarget } from './persistent-backend.js';
import { recoverFailedTurn, parseFailedTurnRecoveryRequest } from './failed-turn-recovery.js';
import { projectCoreOnlyHostFacts } from './core-only-host-facts.js';
import { attachSkillPolicy, detachSkillPolicy } from './skills/im-command.js';
import { readSkillRegistry } from '../services/skill-registry-store.js';
import { getSessionGroup, isSessionGroup, sessionGroupBoardMeta, type SessionGroupBoardMeta } from '../services/session-groups-store.js';
import {
  commitDeviceIsolationActivation,
  DEVICE_ISOLATION_COMMIT_PATH,
  DEVICE_ISOLATION_PREPARE_PATH,
  DEVICE_ISOLATION_RELEASE_PATH,
  logDeviceIsolationActivationError,
  prepareDeviceIsolationActivation,
  releaseDeviceIsolationActivation,
  type DeviceIsolationDaemonResult,
} from './device-isolation-daemon.js';

// Daemon process start (module load ≈ daemon boot). Used by the SSE snapshot
// replay to bound the "recently closed" set to sessions that flipped
// active→closed during THIS run — i.e. restore-time zombies — without replaying
// the entire closed-session history on every connect.
const PROCESS_START_MS = Date.now();

type HeadlessReasoningEffort = NonNullable<HeadlessSessionRecord['reasoningEffort']>;

export interface IpcServerHandle {
  port: number;
  close: () => Promise<void>;
  retireBytedcliSession: (sessionId: string, workerGeneration?: number) => Promise<void>;
}

export type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
) => Promise<void> | void;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

const routes: Route[] = [];

/** Requests that crossed the server-wide trusted-host gate. The legacy
 * write-link handlers consult this marker so they do not verify (and consume)
 * the same one-shot nonce twice. */
const trustedHostRequests = new WeakSet<IncomingMessage>();
const trustedHostRequestSecrets = new WeakMap<IncomingMessage, string>();
export function isTrustedHostIpcRequest(req: IncomingMessage): boolean {
  return trustedHostRequests.has(req);
}

/** Register a handler. Path supports `:name` segments captured into the params object. */
export function ipcRoute(method: string, path: string, handler: Handler): void {
  const keys: string[] = [];
  const pattern = new RegExp(
    '^' + path.replace(/:([a-zA-Z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$',
  );
  routes.push({ method: method.toUpperCase(), pattern, keys, handler });
}

/**
 * EXPECTED_CORE_BOOT_HEADER pins a request to one boot of a core-only
 * service (a native gateway / its Dashboard sends it so a restarted core, or a
 * different daemon now owning the port, can never act on a stale session id).
 * Requests without the header — every fleet caller — pass unchanged. A request
 * carrying it passes only on a core-only service whose current boot id matches;
 * any other daemon, including a fleet daemon, answers 409 rather than serve a
 * caller that expected a specific core.
 */
function coreBootMismatch(
  header: string | string[] | undefined,
  coreOnly: boolean,
  bootId: string,
): boolean {
  if (header === undefined) return false;
  return !coreOnly || header !== bootId;
}

const groupSendStorePath = (larkAppId: string): string => join(config.session.dataDir, `group-sends-${larkAppId}.json`);

export function jsonRes(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** daemon 尚未绑定 larkAppId 时的 503 body。各路由历史上形状不一，按路由原样保留。 */
const NOT_BOUND_BODY = {
  legacy: { error: 'larkAppId_not_set' },
  okFalse: { ok: false, error: 'larkAppId_not_set' },
  botNotFound: { ok: false, error: 'bot_not_found' },
} as const;

/**
 * 给 handler 加上「daemon 已绑定 larkAppId」前置检查：未绑定直接回 503，handler 不会执行。
 * 等价于在 handler 第一行写 `if (!cachedLarkAppId) return jsonRes(res, 503, notBound)`。
 * 路由仍写成 `ipcRoute('PUT', '/api/x', requireBoundBot(async (req, res) => { … }))`。
 */
function requireBoundBot(handler: Handler, notBound: object = NOT_BOUND_BODY.legacy): Handler {
  return (req, res, params) => {
    if (!cachedLarkAppId) return jsonRes(res, 503, notBound);
    return handler(req, res, params);
  };
}

const BAD_JSON: unique symbol = Symbol('bad_json');

/**
 * 读取并解析请求 JSON。`maxBytes` 缺省时无大小上限（同 `readJsonBody(req)`）。
 * 失败时已回写 400 `{ ok: false, error: 'bad_json' }`，超限回 413
 * `{ ok: false, error: 'body_too_large' }`。调用方写 `if (body === BAD_JSON) return;` 即可。
 */
async function readJsonBodyOrBadJson<T = unknown>(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes?: number,
): Promise<T | typeof BAD_JSON> {
  try { return await readJsonBody<T>(req, maxBytes); }
  catch (error) {
    if (error instanceof JsonBodyTooLargeError) {
      jsonRes(res, 413, { ok: false, error: 'body_too_large' });
      return BAD_JSON;
    }
    jsonRes(res, 400, { ok: false, error: 'bad_json' });
    return BAD_JSON;
  }
}

/** `botConfigPutRoute` 的 normalize 结果：待写入的值，或 400 的 error。 */
type NormalizedField = { ok: true; value: unknown } | { ok: false; error: string };
const fieldOk = (value: unknown): NormalizedField => ({ ok: true, value });
const fieldInvalid = (error: string): NormalizedField => ({ ok: false, error });

/** 文本类字段：非字符串 / 空白 → null（清除），否则交给字段自带 parser（与 /botconfig 同口径）。 */
function optionalTextField(spec: ConfigFieldSpec, text: unknown): NormalizedField {
  const raw = typeof text === 'string' ? text : '';
  if (!raw.trim()) return fieldOk(null);
  const coerced = coerceConfigValue(spec, raw);
  return coerced.ok ? fieldOk(coerced.value) : fieldInvalid(coerced.reason);
}

/** 可空正整数字段（body 必须是对象；null / 缺省 = 清除）。 */
function nullableNumberField(key: string) {
  return (raw: unknown, spec: ConfigFieldSpec): NormalizedField => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fieldInvalid('no_valid_fields');
    const input = (raw as Record<string, unknown>)[key];
    if (input === null || input === undefined) return fieldOk(null);
    const c = coerceConfigValue(spec, input);
    if (!c.ok || typeof c.value !== 'number') return fieldInvalid('invalid_number');
    return fieldOk(c.value);
  };
}

/**
 * `PUT <path>` → 改写 bots.json 里一个 config 字段（`findConfigField` + `applyConfigField`，
 * 与 /botconfig 同一写盘 + 热更新路径）的同构骨架：
 *   daemon 未绑定 → 503（notBound）→ 读 JSON（bad_json 400）→ 取字段 spec（缺失 500
 *   spec_missing；字段名是静态表里的，实际不可达）→ `normalize` 得到待写入值或 400 error →
 *   `applyConfigField`（失败 400 `{ ok:false, error: reason }`）→ 200 `respond(value)`。
 * 骨架之外有任何差异（不同的错误形状、写盘前的额外分支）的路由不要硬塞进来，保持手写。
 */
function botConfigPutRoute<B = unknown>(path: string, fieldKey: string, opts: {
  /** 503 body；缺省 legacy `{ error }`。 */
  notBound?: object;
  normalize(body: B, spec: ConfigFieldSpec): NormalizedField | Promise<NormalizedField>;
  /** 写盘成功后的 200 body；入参是 normalize 给出的、已写入的值。 */
  respond(value: unknown): unknown | Promise<unknown>;
  /** 写盘并热更新成功后的副作用（如触发关联卡片对账）；不应影响配置保存的响应。 */
  afterApply?(value: unknown): void | Promise<void>;
}): void {
  ipcRoute('PUT', path, requireBoundBot(async (req, res) => {
    const body = await readJsonBodyOrBadJson<B>(req, res);
    if (body === BAD_JSON) return;
    const spec = findConfigField(fieldKey);
    if (!spec) return jsonRes(res, 500, { ok: false, error: 'spec_missing' });
    const normalized = await opts.normalize(body as B, spec);
    if (!normalized.ok) return jsonRes(res, 400, { ok: false, error: normalized.error });
    const applied = await applyConfigField(cachedLarkAppId, spec, normalized.value);
    if (!applied.ok) return jsonRes(res, 400, { ok: false, error: applied.reason });
    await opts.afterApply?.(normalized.value);
    jsonRes(res, 200, await opts.respond(normalized.value));
  }, opts.notBound));
}

/** Text safe to put in an IPC JSON body. Catch bindings are stack-trace sources;
 *  only `.message` (or a stringified primitive) may leave the process. */
function ipcErrorText(err: unknown): string {
  if (err instanceof Error) return err.message || 'internal error';
  if (typeof err === 'string' || typeof err === 'number' || typeof err === 'boolean') return `${err}`;
  return 'internal error';
}

function rejectProtectedSessionMutation(
  res: ServerResponse,
  values: readonly (DaemonSession | Session)[],
  opts: { allowActivationReplay?: boolean } = {},
): boolean {
  const bySessionId = new Map<string, {
    sessionId: string;
    cliId?: string;
    /** Lets the dashboard name the blocking session instead of a bare id. */
    title?: string;
    reasons: ReturnType<typeof protectedSessionMutationReasons>;
  }>();
  for (const value of values) {
    if (opts.allowActivationReplay && !hasNonActivationSessionMutationOwnership(value)) continue;
    const session = 'session' in value ? value.session : value;
    const reasons = protectedSessionMutationReasons(value);
    if (reasons.length === 0) continue;
    const existing = bySessionId.get(session.sessionId);
    if (existing) {
      existing.reasons = [...new Set([...existing.reasons, ...reasons])];
      continue;
    }
    bySessionId.set(session.sessionId, {
      sessionId: session.sessionId,
      ...(session.cliId ? { cliId: session.cliId } : {}),
      ...(session.title ? { title: session.title } : {}),
      reasons,
    });
  }
  const blockingSessions = [...bySessionId.values()];
  if (blockingSessions.length === 0) return false;
  const codexDispatchOnly = blockingSessions.every(blocker =>
    blocker.reasons.every(reason => reason === 'codex_app_dispatch'));
  jsonRes(res, 409, {
    ok: false,
    error: codexDispatchOnly
      ? 'codex_app_dispatch_pending'
      : 'session_mutation_pending',
    blockingSessions,
  });
  return true;
}

function durableConfigScope(value: string | null): DurableConfigScope | undefined {
  return value === 'bots' || value === 'global' || value === 'group-context' ? value : undefined;
}

function durableConfigPath(scope: DurableConfigScope): string {
  if (scope === 'bots') return requireConfigPath();
  if (scope === 'global') return globalConfigPath();
  return groupContextSettingsStorePath();
}

function durableConfigErrorStatus(error: string): number {
  if (error === 'durable_config_coordinator_unavailable') return 503;
  if (error.startsWith('durable config ')) return 400;
  if (error.includes('_mismatch') || error.includes('_content_drift') || error.includes('_not_drifted')
      || error.includes('_uninitialized') || error.includes('_requires_committed_v2')
      || error === 'durable_config_busy') return 409;
  return 500;
}

ipcRoute('GET', '/api/durable-config-cas', requireBoundBot(async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'durable_config_cas_unauthorized' });
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const scope = durableConfigScope(url.searchParams.get('scope'));
  if (!scope) return jsonRes(res, 400, { ok: false, error: 'invalid_scope' });
  try {
    const inspection = await inspectDurableConfig({ scope, path: durableConfigPath(scope) });
    jsonRes(res, 200, { ok: true, inspection });
  } catch (error) {
    const detail = ipcErrorText(error);
    jsonRes(res, durableConfigErrorStatus(detail), { ok: false, error: detail });
  }
}));

ipcRoute('POST', '/api/durable-config-cas', requireBoundBot(async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'durable_config_cas_unauthorized' });
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const scope = durableConfigScope(url.searchParams.get('scope'));
  if (!scope) return jsonRes(res, 400, { ok: false, error: 'invalid_scope' });
  const body = await readJsonBodyOrBadJson<{
    expectedCommittedSha256?: unknown;
    expectedFileSha256?: unknown;
  }>(req, res);
  if (body === BAD_JSON) return;
  if (typeof body.expectedCommittedSha256 !== 'string'
      || typeof body.expectedFileSha256 !== 'string') {
    return jsonRes(res, 400, { ok: false, error: 'expected_hashes_required' });
  }
  try {
    const inspection = await reconcileDurableConfig({
      scope,
      path: durableConfigPath(scope),
      expectedCommittedSha256: body.expectedCommittedSha256,
      expectedFileSha256: body.expectedFileSha256,
    });
    jsonRes(res, 200, { ok: true, inspection });
  } catch (error) {
    const detail = ipcErrorText(error);
    jsonRes(res, durableConfigErrorStatus(detail), { ok: false, error: detail });
  }
}));

ipcRoute('POST', '/api/durable-config-cas/rebind-path', requireBoundBot(async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'durable_config_cas_unauthorized' });
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const scope = durableConfigScope(url.searchParams.get('scope'));
  if (!scope) return jsonRes(res, 400, { ok: false, error: 'invalid_scope' });
  const body = await readJsonBodyOrBadJson<{
    expectedRecordRevision?: unknown;
    expectedBoundPathSha256?: unknown;
    expectedCurrentPathSha256?: unknown;
    expectedCommittedSha256?: unknown;
    expectedFileSha256?: unknown;
  }>(req, res);
  if (body === BAD_JSON) return;
  if (!Number.isSafeInteger(body.expectedRecordRevision)
      || Number(body.expectedRecordRevision) < 1
      || typeof body.expectedBoundPathSha256 !== 'string'
      || typeof body.expectedCurrentPathSha256 !== 'string'
      || typeof body.expectedCommittedSha256 !== 'string'
      || typeof body.expectedFileSha256 !== 'string') {
    return jsonRes(res, 400, { ok: false, error: 'expected_rebind_proof_required' });
  }
  try {
    const inspection = await rebindDurableConfigPath({
      scope,
      path: durableConfigPath(scope),
      expectedRecordRevision: Number(body.expectedRecordRevision),
      expectedBoundPathSha256: body.expectedBoundPathSha256,
      expectedCurrentPathSha256: body.expectedCurrentPathSha256,
      expectedCommittedSha256: body.expectedCommittedSha256,
      expectedFileSha256: body.expectedFileSha256,
    });
    jsonRes(res, 200, { ok: true, inspection });
  } catch (error) {
    const detail = ipcErrorText(error);
    jsonRes(res, durableConfigErrorStatus(detail), { ok: false, error: detail });
  }
}));

ipcRoute('POST', '/api/durable-config-cas/rebind-and-reconcile', requireBoundBot(async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'durable_config_cas_unauthorized' });
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const scope = durableConfigScope(url.searchParams.get('scope'));
  if (!scope) return jsonRes(res, 400, { ok: false, error: 'invalid_scope' });
  const body = await readJsonBodyOrBadJson<{
    expectedRecordRevision?: unknown;
    expectedBoundPathSha256?: unknown;
    expectedCurrentPathSha256?: unknown;
    expectedCommittedSha256?: unknown;
    expectedFileSha256?: unknown;
  }>(req, res);
  if (body === BAD_JSON) return;
  if (!Number.isSafeInteger(body.expectedRecordRevision)
      || Number(body.expectedRecordRevision) < 1
      || typeof body.expectedBoundPathSha256 !== 'string'
      || typeof body.expectedCurrentPathSha256 !== 'string'
      || typeof body.expectedCommittedSha256 !== 'string'
      || typeof body.expectedFileSha256 !== 'string') {
    return jsonRes(res, 400, { ok: false, error: 'expected_rebind_reconcile_proof_required' });
  }
  try {
    const inspection = await rebindAndReconcileDurableConfig({
      scope,
      path: durableConfigPath(scope),
      expectedRecordRevision: Number(body.expectedRecordRevision),
      expectedBoundPathSha256: body.expectedBoundPathSha256,
      expectedCurrentPathSha256: body.expectedCurrentPathSha256,
      expectedCommittedSha256: body.expectedCommittedSha256,
      expectedFileSha256: body.expectedFileSha256,
    });
    jsonRes(res, 200, { ok: true, inspection });
  } catch (error) {
    const detail = ipcErrorText(error);
    jsonRes(res, durableConfigErrorStatus(detail), { ok: false, error: detail });
  }
}));

ipcRoute('POST', SUPERVISOR_SHUTDOWN_ROUTE, async (req, res) => {
  // CONTRACT: accepting a shutdown here is an intentional stop. External
  // callers bypassing `botmux stop` must write the watchdog stop-intent
  // marker themselves (markWatchdogStopped in autostart.ts); otherwise the
  // watchdog will resurrect the fleet as if it had crashed.
  // The production server-wide HMAC gate records trusted requests here. Keep
  // an explicit route-local check: shutdown is never a bare loopback API.
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'supervisor_shutdown_unauthorized' });
  }
  const registration = supervisorShutdownRegistration;
  if (!registration) {
    return jsonRes(res, 503, { ok: false, error: 'supervisor_shutdown_not_ready' });
  }
  let body: unknown;
  try { body = await readJsonBody(req); }
  catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  if (!isExactSupervisorShutdownRequest(registration, body)) {
    return jsonRes(res, 409, { ok: false, error: 'supervisor_shutdown_generation_mismatch' });
  }
  // ACK means this exact in-memory generation accepted the request; the CLI
  // still proves OS/PM2 quiescence. Start after flushing the ACK so a long Riff
  // drain cannot turn a valid request into an ambiguous transport timeout.
  jsonRes(res, 202, {
    ok: true,
    accepted: true,
    larkAppId: registration.larkAppId,
    bootInstanceId: registration.bootInstanceId,
    processStartIdentity: registration.processStartIdentity,
  });
  setImmediate(() => {
    void registration.shutdown().catch(error => {
      logger.error(`supervisor shutdown failed: ${ipcErrorText(error)}`);
    });
  });
});
export class JsonBodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`JSON request body exceeds ${maxBytes} bytes`);
    this.name = 'JsonBodyTooLargeError';
  }
}

export class AbortDeadlineError extends Error {
  constructor(
    readonly label: string,
    readonly timeoutMs: number,
  ) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'AbortDeadlineError';
  }
}

/** 校验跨进程 JSON envelope，只接受普通对象和完整、精确的自有字段集合。 */
export function hasExactSafeJsonKeys(
  value: unknown,
  expectedKeys: readonly string[],
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Object.keys(value);
  if (keys.length !== expectedKeys.length) return false;
  if (['__proto__', 'prototype', 'constructor'].some(key => Object.hasOwn(value, key))) {
    return false;
  }
  const expected = new Set(expectedKeys);
  return keys.every(key => expected.has(key));
}

/**
 * 为支持 AbortSignal 的底层操作设置硬截止时间。Promise.race 保证调用方按时释放
 * in-flight 状态，AbortController 同时取消仍在执行的网络或子进程操作。
 */
export async function runWithAbortDeadline<T>(
  label: string,
  timeoutMs: number,
  task: (signal: AbortSignal, deadlineAt: number) => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive safe integer');
  }
  const controller = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new AbortDeadlineError(label, timeoutMs);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([task(controller.signal, deadlineAt), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readJsonBody<T = unknown>(
  req: IncomingMessage,
  maxBytes?: number,
): Promise<T> {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
    throw new RangeError('maxBytes must be a positive safe integer');
  }
  if (maxBytes !== undefined) {
    const declared = req.headers?.['content-length'];
    const declaredBytes = typeof declared === 'string' && /^\d+$/.test(declared)
      ? Number(declared)
      : undefined;
    if (declaredBytes !== undefined && declaredBytes > maxBytes) {
      req.once('error', () => {});
      req.resume();
      throw new JsonBodyTooLargeError(maxBytes);
    }

    const body = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;
      const cleanup = () => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.off('aborted', onAborted);
      };
      const rejectOnce = (error: Error, drain = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (drain) {
          // 不销毁 keep-alive socket，只丢弃剩余正文，让调用方仍能返回 413。
          req.once('error', () => {});
          req.resume();
        }
        reject(error);
      };
      const onData = (raw: Buffer | string) => {
        if (settled) return;
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          chunks.length = 0;
          rejectOnce(new JsonBodyTooLargeError(maxBytes), true);
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks, totalBytes));
      };
      const onError = (error: Error) => rejectOnce(error);
      const onAborted = () => rejectOnce(new Error('request aborted'));
      req.on('data', onData);
      req.once('end', onEnd);
      req.once('error', onError);
      req.once('aborted', onAborted);
    });
    if (body.byteLength === 0) return {} as T;
    return JSON.parse(body.toString('utf8'));
  }

  const chunks: Buffer[] = [];
  for await (const c of req) {
    const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {} as T;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

class IpcBodyTooLargeError extends Error {}
class IpcBodyTimeoutError extends Error {}

/** Strict reader for the one unauthenticated capability challenge route. The
 * generic IPC reader intentionally has no cap for trusted-host endpoints; a
 * loopback-confined process must not be able to buffer arbitrary chunked input
 * before its capability is checked. */
async function readBoundedJsonBody<T = unknown>(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<T> {
  return (await readBoundedJsonBodyWithRaw<T>(req, maxBytes, timeoutMs)).body;
}

async function readBoundedJsonBodyWithRaw<T = unknown>(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ body: T; raw: Buffer }> {
  const contentLength = req.headers['content-length'];
  if (typeof contentLength === 'string') {
    if (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes) {
      throw new IpcBodyTooLargeError('request body too large');
    }
  }
  return await new Promise<{ body: T; raw: Buffer }>((resolve, reject) => {
    if (req.aborted || req.destroyed) {
      reject(new Error('request aborted'));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.pause();
      cleanup();
      reject(err);
    };
    const onData = (raw: Buffer | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      total += chunk.length;
      if (total > maxBytes) {
        fail(new IpcBodyTooLargeError('request body too large'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        const raw = Buffer.concat(chunks, total);
        resolve({
          body: raw.length === 0 ? {} as T : JSON.parse(raw.toString('utf8')) as T,
          raw,
        });
      } catch (err) {
        reject(err);
      }
    };
    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new Error('request aborted'));
    const onClose = () => {
      if (!req.readableEnded) fail(new Error('request aborted'));
    };
    const timer = setTimeout(
      () => fail(new IpcBodyTimeoutError('request body timed out')),
      timeoutMs,
    );
    timer.unref?.();
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
    req.once('close', onClose);
  });
}

function closeUntrustedRequestAfterResponse(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('connection', 'close');
  res.once('finish', () => req.destroy());
  // Drain whatever is already buffered until the response has been flushed;
  // the finish hook then closes a partial/slow body instead of reusing it as a
  // keep-alive request.
  req.resume();
}

// ─── Trusted-host auth (loopback + route-bound HMAC) ────────────────────────
//
// Production start enables a server-wide gate: loopback is connectivity, not
// identity, because a Linux bwrap CLI keeps host networking for model egress.
// Every data/read or mutation route therefore requires proof that the caller
// can read ~/.botmux/.dashboard-secret. Only health and a tiny set of handlers
// with their own exact live-worker capability checks are admitted without it.
// The two write-link handlers retain their historical local check for unit-test
// compatibility; production requests arrive pre-authorized and are marked in
// trustedHostRequests so the one-shot nonce is not consumed twice.
let injectedIpcSecret: string | null = null;
/** Test seam: override the secret used to verify token-route HMAC. */
export function setIpcAuthSecret(secret: string | null): void { injectedIpcSecret = secret; }
let loggedUnsafeIpcSecretAt = 0;
/**
 * Load the machine-local dashboard secret used to verify token-route HMAC.
 *
 * Goes through {@link loadDashboardSecret} — the same strict host-authority
 * reader the dashboard and daemon startup use — instead of a bare
 * `readFileSync`: the leaf must be a regular 0600 file owned by the current
 * user and must NOT be a symlink, and `~/.botmux` must not be
 * group/other-writable. This is a per-request verifier on ~96 daemon IPC routes,
 * so an attacker who can plant a symlink or loose-perms `.dashboard-secret` after
 * boot must not have that content trusted as the HMAC key here (the dashboard
 * caches its secret once at startup; this path re-reads every request, so it is
 * the more exposed reader).
 *
 * Fail-closed either way: an unsafe shape returns `null` (→ nobody can sign →
 * 401) rather than being followed. We log it — throttled, since this runs per
 * request — so a planted/misconfigured credential is diagnosable instead of
 * looking identical to "no secret on disk".
 */
function ipcAuthSecret(): string | null {
  if (injectedIpcSecret) return injectedIpcSecret;
  try {
    return loadDashboardSecret(dashboardSecretPath());
  } catch (err) {
    if (err instanceof UnsafeHostAuthorityFileError) {
      const now = Date.now();
      if (now - loggedUnsafeIpcSecretAt > 60_000) {
        loggedUnsafeIpcSecretAt = now;
        logger.error(`[dashboard-ipc] 拒绝使用不安全的 .dashboard-secret：${err.message}（IPC 鉴权 fail-closed）`);
      }
      return null;
    }
    return null;
  }
}
/** Authenticate legacy terminal-token routes with the machine-local dashboard
 * secret. Workflow v3 mutations intentionally use their separate, full-request
 * protocol (`workflows/v3/daemon-ipc-auth`) and must never call this bare
 * ts:nonce verifier. */
export function ipcHmacAuthorized(req: IncomingMessage, bind?: string): boolean {
  if (trustedHostRequests.has(req)) return true;
  const secret = ipcAuthSecret();
  if (!secret) return false; // fail-closed: no secret on disk → nobody can sign
  const ts = req.headers['x-botmux-cli-ts'];
  const nonce = req.headers['x-botmux-cli-nonce'];
  const sig = req.headers['x-botmux-cli-auth'];
  if (typeof ts !== 'string' || typeof nonce !== 'string' || typeof sig !== 'string') return false;
  return verifyHmac(secret, { ts, nonce, sig }, req.socket.remoteAddress ?? '', bind).ok;
}

function tokenRouteAuthorized(req: IncomingMessage, bind?: string): boolean {
  return ipcHmacAuthorized(req, bind);
}

function routeHasPublicAccess(method: string, pathname: string): boolean {
  // Liveness contains no data and performs no mutation. /healthz is the
  // core-only public alias of /__health (riff's sandbox launcher polls it).
  return method === 'GET' && (pathname === '/__health' || pathname === '/healthz');
}

/**
 * Core-only ONLY: the exact riff-facing routes that bypass the trusted-host HMAC
 * when the daemon runs headless in riff's sandbox. Everything else STILL requires
 * the HMAC (codex P1: authRequired:false opened all 96 IPC routes — a co-resident
 * model turn could read/perturb sessions, scheduler, mutations). A native gateway
 * core holding its gateway's credential requires the HMAC on these as well (the
 * credential, or the Dashboard secret where NATIVE_GATEWAY_EXCLUSIVE_ROUTE_PATTERNS
 * allows it). This is a tight allowlist of drive-my-own-turn + poll-my-own-output
 * surfaces:
 *   POST /api/trigger                              (start a turn)
 *       · options.steer=true authorizes a best-effort native turn/steer into
 *         a live codex-app turn; same drive-my-own-turn trust surface, no extra
 *         route or capability.
 *   POST /api/sessions/:id/turns/:triggerId/interrupt (stop exact turn)
 *   GET  /api/sessions/:id/trigger-result          (poll final)
 *   GET  /api/sessions/:id/insight                 (poll conversation/progress)
 *   GET  /api/sessions/:id/host-facts              (read safe session-host facts)
 * `/api/asks/answer` is deliberately EXCLUDED — it is askId-keyed with no
 * session/turn binding, so exposing it would let any co-resident turn hijack
 * another pending ask (codex). riff's async main-link needs no awaiting_input;
 * a future clarify path must be a sessionId+interaction-bound endpoint.
 */
function routeIsCoreOnlyPublic(method: string, pathname: string): boolean {
  if (method === 'POST' && pathname === '/api/trigger') return true;
  if (method === 'POST' && /^\/api\/sessions\/[^/]+\/turns\/[^/]+\/interrupt$/.test(pathname)) return true;
  if (method === 'GET') {
    return /^\/api\/sessions\/[^/]+\/trigger-result$/.test(pathname)
      || /^\/api\/sessions\/[^/]+\/insight$/.test(pathname)
      || /^\/api\/sessions\/[^/]+\/host-facts$/.test(pathname);
  }
  return false;
}

const NATIVE_GATEWAY_EXCLUSIVE_ROUTES = NATIVE_GATEWAY_EXCLUSIVE_ROUTE_PATTERNS.map(pattern => new RegExp(
  '^' + pattern.replace(/:([a-zA-Z]+)/g, '([^/]+)') + '$',
));

/** Whether `pathname` is a route only the native gateway calls (any method). */
function routeIsNativeGatewayExclusive(pathname: string): boolean {
  return NATIVE_GATEWAY_EXCLUSIVE_ROUTES.some(route => route.test(pathname));
}

export function routeHasNarrowUntrustedAuth(method: string, pathname: string): boolean {
  // Dispatch-launch daemon traffic carries its own full-envelope HMAC bound to
  // the target app, bound port, boot instance, method, path and exact body.
  // Let those handlers authenticate it instead of requiring the unrelated
  // dashboard trusted-host envelope first.
  const dispatchMatch = pathname.match(new RegExp(
    `^${DISPATCH_LAUNCH_IPC_ROUTE_PREFIX}/(dl_[0-9a-f]{32})(?:/(prepare|start|cancel))?$`,
  ));
  if (dispatchMatch) {
    const action = dispatchMatch[2];
    if ((method === 'GET' && action === undefined)
        || (method === 'POST' && action !== undefined)) return true;
  }
  // collab.preflight 与 dispatch-launch 同源：自带全 envelope HMAC，handler 认证。
  if (method === 'POST' && pathname.match(new RegExp(`^${COLLAB_IPC_ROUTE_PREFIX}/[0-9a-f]{64}/preflight$`))) return true;
  // collab.kickoff：prepare/start/cancel（POST）+ query（GET）。
  if (pathname.match(new RegExp(`^${COLLAB_IPC_ROUTE_PREFIX}/[0-9a-f]{64}/kickoff/[0-9a-f]{64}(?:/(prepare|start|cancel))?$`))) {
    const action = pathname.match(/[0-9a-f]{64}\/(prepare|start|cancel)$/)?.[1];
    if ((method === 'GET' && action === undefined) || (method === 'POST' && action !== undefined)) return true;
  }
  if (method === 'POST' && /^\/api\/sessions\/[^/]+\/lark-tool-identity$/.test(pathname)) return true;
  // The receiver action endpoint performs its own rotating worker-capability
  // verification and then enters the durable action ledger. Keeping this one
  // aperture is what preserves managed meeting actions from inside bwrap.
  if (method === 'POST' && pathname === '/api/vc-meetings/action-request') return true;
  // Human summary sharing uses the same rotating capability, plus an exact IM
  // turn and frozen sharing policy. The handler, not host HMAC, proves authority.
  if (method === 'POST' && pathname === '/api/vc-meetings/share-summary') return true;
  // These two CLI-in-sandbox endpoints verify the same rotating capability in
  // their handlers and bind it to body.sessionId. They cannot be bare loopback
  // exceptions: a receiver that learned another session id could otherwise
  // forge readiness or an ask for that session.
  if (method === 'POST' && pathname === '/api/session-ready') return true;
  if (method === 'POST' && pathname === '/api/claude-compaction-start-v1') return true;
  // All three handleAskRequest spellings (legacy, form and no-deadline), plus
  // cli-resolved, authenticate through that same session-scoped capability.
  if (method === 'POST' && (pathname === '/api/asks' || pathname === '/api/asks/form-v1' || pathname === '/api/asks/no-deadline-v1' || pathname === '/api/asks/cli-resolved')) return true;
  // The dsh-tui wrapper plugin's structured end-of-turn report (`botmux
  // __turn-idle-v2`) runs INSIDE the CLI process, so it cannot read the host
  // secret either. The handler verifies this session's rotating per-turn
  // capability AND binds the claimed (turn, dispatch generation) to the origin
  // that token was minted for, refusing anything else with 403 — without this
  // aperture the outer 401 makes that fence unreachable and the channel is
  // silently dead in every isolated (bwrap / read-isolated) session.
  if (method === 'POST' && pathname === '/api/turn-idle') return true;
  // Claude's StopFailure hook client (`botmux __claude-stop-failure-v1`) runs
  // inside the CLI process for the same reason and gets the same treatment:
  // its handler verifies the rotating capability and binds the claimed turn.
  if (method === 'POST' && pathname === '/api/claude-stop-failure') return true;
  // botmux slash / botmux role switch（角色切换）/ botmux delete（关闭自身）：合法调用方
  // 是会话内的 CLI 自身，沙箱 / 读隔离下读不到 host secret。handler 内验证
  // 该会话的 rotating per-turn
  // capability 并绑定到 URL 里的 sessionId（同 /api/asks 姿势）——capability 只
  // 证明「我是这个会话当前这一轮的 CLI」，选不了别的会话。
  if (method === 'POST' && /^\/api\/sessions\/[^/]+\/(?:slash|cd|close|preview|chat-rename|chat-manager|rename|project|project-workstream|dispatch-tree|decision-board|decision-board\/upload|superagent|task-routing|project-dispatch-policy|continuation|self-continue|dispatch-handoff|durable-send|turn-delivery|duty-publication|turn-reply|feedback-send-lease|reply-card-ready|feedback-bind|deferred-topic|link-refs\/register|link-refs\/resolve|auth-request|auth-status|auth-check|native-gateway-send)$/.test(pathname)) return true;
  // UserPromptSubmit hook 的 envelope claim：沙箱内 hook 读不到 host secret，
  // 走 body 里的 per-turn capability；handler 内 sessionCliIpcAuth 绑定到 URL 的
  // sessionId + 按 managedTurnOrigin.turnId 权威取（同 /close 姿势）。
  if (method === 'POST' && /^\/api\/sessions\/[^/]+\/prompt-ctx\/claim$/.test(pathname)) return true;
  if (method === 'POST' && /^\/api\/sessions\/[^/]+\/native-subagent-runtime$/.test(pathname)) return true;
  if (method === 'POST' && pathname === '/api/hooks/emit') return true;
  // Read-only tag readback authenticates the exact session in its handler.
  if (method === 'GET' && pathname === '/api/session-tag') return true;
  if (method === 'POST' && pathname === '/api/attention') return true;
  // A sandboxed report cannot read the host HMAC secret. This narrow route
  // validates the current session's rotating capability, binds the dispatch
  // root server-side, then lets the trusted daemon relay to the orchestrator.
  if (method === 'POST' && pathname === REPORT_SESSION_RELAY_ROUTE) return true;
  // Same posture for a workflow node's structured submission: the handler
  // verifies the session's rotating capability and the signed handoff binding.
  if (method === 'POST' && pathname === WORKFLOW_NODE_REPORT_ROUTE) return true;
  if (method === 'POST' && pathname === '/api/shared-dispatch') return true;
  if (method === 'POST' && pathname === DISPATCH_REPORT_REGISTER_ROUTE) return true;
  if (method === 'POST' && pathname === DISPATCH_REPORT_CONTINUE_ROUTE) return true;
  if (method === 'POST' && pathname === DISPATCH_USER_DELIVERY_ROUTE) return true;
  // `botmux send --mention` handoff: an isolated CLI (macOS read isolation)
  // has no host secret either; both handlers verify the live turn capability.
  if (method === 'POST' && pathname === DISPATCH_USER_MENTION_PREPARE_ROUTE) return true;
  if (method === 'POST' && pathname === DISPATCH_USER_MENTION_BIND_ROUTE) return true;
  // `botmux schedule add` / `update|remove|pause|resume|run` run inside the CLI
  // process and, in a sandboxed / read-isolated session, cannot read the host
  // secret. Both handlers already authenticate through authorizeSessionScopedIpc
  // (rotating per-turn capability bound to body.sessionId) and derive creator /
  // operator identity from the live turn; without this aperture the outer 401
  // makes those checks unreachable and scheduling is dead for every sandboxed bot.
  if (method === 'POST' && pathname === SCHEDULE_DELEGATED_ADD_ROUTE) return true;
  if (method === 'POST' && pathname === SCHEDULE_MANAGED_MUTATE_ROUTE) return true;
  // macOS read-isolated `botmux send` presents a rotating worker capability;
  // the handler writes the authoritative tuple into a host-owned read-only
  // proof sidecar, so loopback response spoofing cannot confer authority.
  if (method === 'POST' && pathname === MANAGED_ORIGIN_ATTEST_ROUTE) return true;
  // The daemon authenticates this route from the live loopback peer process
  // and its private worker IPC state. It intentionally accepts no file/env
  // capability because those are writable by an unconfined same-UID Agent.
  if (method === 'POST' && pathname === CURRENT_ACTOR_ROUTE) return true;
  if (method === 'POST' && pathname === CURRENT_EXECUTION_ROUTE) return true;
  if (method === 'POST' && pathname === BYTEDCLI_EXEC_ROUTE) return true;
  // Same lineage proof as current-execution; the reply carries identity env
  // CONTENT, so it is admitted only through this exact route.
  if (method === 'POST' && pathname === CURRENT_EXECUTION_IDENTITY_ROUTE) return true;
  // Both handlers independently prove the socket peer, never a supplied PID.
  if (method === 'POST' && [BACKGROUND_REGISTRATION_ROUTE, BACKGROUND_REVOKE_ROUTE].includes(pathname)) return true;
  // Workflow v3 mutations carry their own domain-separated full-envelope
  // protocol (request signature over method/path/exact body with nonce
  // anti-replay + boot audience, signed response), keyed on the same host
  // secret as the outer gate. The handler fail-closes on that envelope, which
  // is strictly stronger binding than the outer ts:nonce HMAC, so the prefix
  // is admitted here instead of being double-signed with the same secret.
  if (method === 'POST' && pathname.startsWith(`${WORKFLOW_DAEMON_IPC_ROUTE_PREFIX}/`)) return true;
  // Workflow v3 session relay: sandboxed / read-isolated chat CLIs cannot read
  // the host secret, so these handlers verify the session's rotating per-turn
  // capability and re-derive the caller tuple from the daemon's own live
  // session record (same posture as /api/asks above).
  if (method === 'POST' && pathname.startsWith(`${V3_SESSION_RUN_MUTATION_ROUTE_PREFIX}/`)) return true;
  return false;
}

function trustedHostAuthorized(
  req: IncomingMessage,
  pathname: string,
  port: number,
  secret: string,
): { ok: true } | { ok: false; reason: string } {
  const ts = req.headers['x-botmux-cli-ts'];
  const nonce = req.headers['x-botmux-cli-nonce'];
  const sig = req.headers['x-botmux-cli-auth'];
  if (typeof ts !== 'string' || typeof nonce !== 'string' || typeof sig !== 'string') {
    return { ok: false, reason: 'missing_headers' };
  }
  const bind = cliAuthBind(req.method ?? 'GET', pathname, port);
  const verified = verifyHmac(
    secret,
    { ts, nonce, sig },
    req.socket.remoteAddress ?? '',
    bind,
  );
  return verified.ok
    ? { ok: true }
    : { ok: false, reason: verified.reason ?? 'unauthorized' };
}

// Trusted-host only: no entry in the core-only public route allowlist.
ipcRoute('GET', NATIVE_GATEWAY_ROUTE_PATTERNS.sourceIdentity, (req, res) => {
  let apiOnly = false;
  try { apiOnly = getBot(cachedLarkAppId).config.apiOnly === true; } catch { /* fail closed */ }
  if (!isCoreOnlyProcess() || !apiOnly) return jsonRes(res, 404, { ok: false });
  const sid = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId');
  const ds = sid ? findActiveBySessionId(sid) : undefined;
  const worker = ds?.worker;
  // Only a live worker of this bot's session has a terminal to prove.
  const workerLive = !!ds
    && ds.larkAppId === cachedLarkAppId
    && worker?.connected === true
    && !worker.killed
    && worker.exitCode === null
    && worker.signalCode === null;
  const terminal = workerLive && sid && worker?.pid
    ? {
      sessionId: sid,
      workerPid: worker.pid,
      workerProcessStart: readDurableProcessIdentity(worker.pid),
      proxyPort: getTerminalAdvertisedPort(),
    }
    : undefined;
  const identity: NativeGatewaySourceIdentity = {
    ok: true,
    coreOnly: true,
    coreBotId: cachedLarkAppId,
    bootInstanceId: getDaemonBootId(),
    pid: process.pid,
    processStart: readDurableProcessIdentity(process.pid),
    ...(terminal ? { terminal } : {}),
  };
  return jsonRes(res, 200, identity);
});

ipcRoute('GET', '/__health', (_req, res) => {
  jsonRes(res, 200, { ok: true });
});
// Core-only readiness barrier (codex P1-3): the daemon binds its HTTP port BEFORE
// restoreActiveSessions / v3 cold-attach / scheduler finish, so a launcher that
// triggers the instant the port answers would race durable restore (transient
// not_found / re-fire). /healthz returns 503 until the daemon marks itself ready
// (setCoreOnlyReady, called AFTER restore in daemon.ts). Non-core-only daemons
// never set this gate, so /healthz stays an unconditional 200 there.
let coreOnlyReadinessGate = false; // true only in core-only, until ready
let coreOnlyReady = false;
export function armCoreOnlyReadinessGate(): void { coreOnlyReadinessGate = true; }
export function setCoreOnlyReady(): void { coreOnlyReady = true; }
/** @internal test-only: reset the core-only readiness gate between cases. */
export function __testOnly_resetCoreOnlyReadiness(): void { coreOnlyReadinessGate = false; coreOnlyReady = false; }
/** @internal test-only: clear shared attestation/runtime nonce and proof counters. */
export function __testOnly_resetManagedOriginRuntimeAuthState(): void {
  managedOriginOutstandingProofs.clear();
  managedOriginPreauthInFlight = 0;
  nativeSubagentRuntimePreauthInFlight = 0;
  nativeSubagentRuntimeNonceStore = createNativeSubagentRuntimeNonceStore();
  relayedTurnReplyInFlight = 0;
  relayedTurnReplySessionInFlight.clear();
  relayedTurnReplyQuota.clear();
  relayedTurnReplyResultCache.clear();
}
/** @internal test-only: override runtime nonce-store behavior for capacity tests. */
export function __testOnly_setNativeSubagentRuntimeNonceStore(
  store: NativeSubagentRuntimeNonceStore | null,
): void {
  nativeSubagentRuntimeNonceStore = store ?? createNativeSubagentRuntimeNonceStore();
}
/** True when the readiness gate is armed (core-only) but restore hasn't finished.
 *  The server-level gate returns 503 for the public control routes in this state,
 *  and /healthz reports 'starting' — a barrier so riff can't trigger into a racing
 *  durable restore even if it skips the healthz probe (codex P1). */
function coreOnlyNotReady(): boolean { return coreOnlyReadinessGate && !coreOnlyReady; }
// Public alias for core-only: riff's sandbox launcher polls GET /healthz to know
// the service is FULLY up (bound AND restore-complete). 200 {ok:true} once ready;
// 503 {ok:false,status:'starting'} while the readiness gate is armed but not ready.
ipcRoute('GET', '/healthz', (_req, res) => {
  if (coreOnlyNotReady()) {
    return jsonRes(res, 503, { ok: false, status: 'starting' });
  }
  jsonRes(res, 200, { ok: true });
});

const MANAGED_ORIGIN_ATTEST_BODY_MAX_BYTES = 2 * 1024;
const MANAGED_ORIGIN_ATTEST_BODY_TIMEOUT_MS = 1_000;
const MANAGED_ORIGIN_ATTEST_MAX_PREAUTH_IN_FLIGHT = 128;
const MANAGED_ORIGIN_ATTEST_MAX_OUTSTANDING_PER_SESSION = 64;
const managedOriginOutstandingProofs = new Map<string, number>();
let managedOriginPreauthInFlight = 0;

async function handleManagedOriginAttestation(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: {
    sessionId?: unknown;
    originChannelId?: unknown;
    channelId?: unknown;
    originCapability?: unknown;
    nonce?: unknown;
  };
  try {
    body = await readBoundedJsonBody(
      req,
      MANAGED_ORIGIN_ATTEST_BODY_MAX_BYTES,
      MANAGED_ORIGIN_ATTEST_BODY_TIMEOUT_MS,
    );
  }
  catch (err) {
    if (err instanceof IpcBodyTooLargeError || err instanceof IpcBodyTimeoutError) {
      closeUntrustedRequestAfterResponse(req, res);
    }
    return jsonRes(
      res,
      err instanceof IpcBodyTooLargeError
        ? 413
        : err instanceof IpcBodyTimeoutError
          ? 408
          : 400,
      {
        ok: false,
        error: err instanceof IpcBodyTooLargeError
          ? 'body_too_large'
          : err instanceof IpcBodyTimeoutError
            ? 'body_timeout'
            : 'bad_json',
      },
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonRes(res, 400, { ok: false, error: 'bad_attestation_request' });
  }
  const sessionId = typeof body.sessionId === 'string' && body.sessionId.length <= 256
    ? body.sessionId
    : '';
  const capability = typeof body.originCapability === 'string'
    && /^[a-f0-9]{32,128}$/i.test(body.originCapability)
    ? body.originCapability
    : '';
  const channelId = typeof (body.originChannelId ?? body.channelId) === 'string'
    && /^[a-f0-9]{64}$/.test((body.originChannelId ?? body.channelId) as string)
    ? (body.originChannelId ?? body.channelId) as string
    : '';
  const nonce = typeof body.nonce === 'string' && /^[a-f0-9]{64}$/.test(body.nonce)
    ? body.nonce
    : '';
  if (!sessionId || !channelId || !capability || !nonce) {
    return jsonRes(res, 400, { ok: false, error: 'bad_attestation_request' });
  }
  const ds = findActiveBySessionId(sessionId);
  const worker = ds?.worker;
  let workerPidLive = false;
  if (worker && Number.isSafeInteger(worker.pid) && (worker.pid ?? 0) > 0) {
    try {
      process.kill(worker.pid!, 0);
      workerPidLive = true;
    } catch { /* ESRCH/EPERM/invalid pid all fail closed */ }
  }
  const workerLive = !!worker
    && worker.connected === true
    && !worker.killed
    && worker.exitCode === null
    && worker.signalCode === null
    && workerPidLive;
  const liveTurnId = ds?.managedTurnOrigin?.turnId;
  const verified = authorizeSessionScopedIpc({
    trustedHost: false,
    sessionExists: !!ds,
    receiverSession: !!ds?.session.vcMeetingReceiver,
    allowReceiver: true,
    sessionId,
    liveOrigin: ds?.managedTurnOrigin,
    claimedCapability: capability,
  });
  if (!verified.ok || !ds?.managedTurnOrigin || !liveTurnId || !workerLive) {
    const reason = !ds ? 'no_session' : !workerLive ? 'worker_not_live' : !liveTurnId ? 'no_live_origin' : 'capability_mismatch';
    if (typeof logOriginAuthRefusal === 'function') logOriginAuthRefusal(sessionId, 'managed_origin_attest', reason, ds);
    return jsonRes(res, 403, { ok: false, error: 'origin_unproven' });
  }
  const origin = ds.managedTurnOrigin;
  if (!origin.originChannelId || !/^[a-f0-9]{64}$/.test(origin.originChannelId)) {
    return jsonRes(res, 403, { ok: false, error: 'origin_channel_unproven' });
  }
  if (channelId !== origin.originChannelId) {
    return jsonRes(res, 403, { ok: false, error: 'origin_channel_unproven' });
  }
  const codexDecision = validateCodexAppManagedSendOrigin(
    ds.session.codexAppDispatchLedger,
    origin,
    ds.initConfig?.cliId === 'codex-app' || ds.session.cliId === 'codex-app',
    true, // A proof identifies the caller; cmdSend still gates the provider write.
  );
  if (!codexDecision.ok) {
    return jsonRes(res, 409, { ok: false, error: 'origin_not_sendable' });
  }
  const outstanding = managedOriginOutstandingProofs.get(sessionId) ?? 0;
  if (outstanding >= MANAGED_ORIGIN_ATTEST_MAX_OUTSTANDING_PER_SESSION) {
    return jsonRes(res, 429, { ok: false, error: 'too_many_attestations' });
  }
  // Credentials and the allowlist stay on the host. A proof carries only the
  // authorization for this exact caller/turn, never a client-selected identity.
  let scheduleBot;
  try { scheduleBot = getBot(ds.larkAppId); } catch { /* unavailable => denied */ }
  const scheduleCaller = {
    callerOpenId: origin.callerOpenId,
    allowedUsers: scheduleBot?.config.allowedUsers,
    resolvedAllowedUsers: scheduleBot?.resolvedAllowedUsers,
    resolutionCache: readAllowedUsersResolveCache(config.session.dataDir, ds.larkAppId),
  };
  const scheduleCreator = authorizeOwnerlessScheduleCreator(scheduleCaller);
  const scheduleOperator = authorizeScheduleOperator(scheduleCaller);
  // The confined caller's own row, located by the live tuple just verified.
  // Dropped (never sent malformed) when a legacy row does not fit the shape.
  const live = ds.session;
  // A cross-chat followed turn deliberately has no generic caller: publishing
  // one would widen schedule/credential consumers to a person who spoke in a
  // different chat. bots invite alone opts into the registry proof of the
  // EXECUTION identity turn (identityTurnId ?? turnId), never a newer envelope
  // that merely overtook a callerless schedule/trigger while preserving its
  // principal. Its operator verdict uses the SAME live bot allowlist.
  const crossChatHuman = origin.callerOpenId === undefined
    ? registryCrossChatHumanSender(live, origin.identityTurnId ?? liveTurnId)
    : undefined;
  const botsInviteCrossChat = crossChatHuman ? {
    callerOpenId: crossChatHuman.senderOpenId,
    crossChatOrigin: crossChatHuman.crossChatOrigin,
    operator: authorizeScheduleOperator({
      ...scheduleCaller,
      callerOpenId: crossChatHuman.senderOpenId,
    }),
  } : undefined;
  const turnRootMessageId = live.scope === 'chat'
    ? pickTurnReplyTarget(live, liveTurnId)?.rootMessageId
    : undefined;
  const sessionLocation = {
    status: live.status,
    chatId: live.chatId,
    rootMessageId: live.rootMessageId,
    ...(turnRootMessageId ? { turnRootMessageId } : {}),
    ...(live.workingDir ? { workingDir: live.workingDir } : {}),
    ...(live.chatType ? { chatType: live.chatType } : {}),
    ...(live.scope ? { scope: live.scope } : {}),
    ...(live.ownerOpenId ? { ownerOpenId: live.ownerOpenId } : {}),
    ...(live.ownerUnionId ? { ownerUnionId: live.ownerUnionId } : {}),
  };
  let proofPath: string;
  try {
    proofPath = writeManagedOriginAttestationProof({
      dataDir: config.session.dataDir,
      proof: {
        domain: MANAGED_ORIGIN_PROOF_DOMAIN,
        version: 1,
        nonce,
        channelId: origin.originChannelId,
        sessionId,
        turnId: liveTurnId,
        scheduleCreator,
        scheduleOperator,
        ...(botsInviteCrossChat ? { botsInviteCrossChat } : {}),
        ...(origin.callerOpenId ? { callerOpenId: origin.callerOpenId } : {}),
        larkAppId: ds.larkAppId,
        allowArbitraryMention: scheduleBot?.config.allowArbitraryMention === true,
        ...(origin.dispatchAttempt !== undefined
          ? { dispatchAttempt: origin.dispatchAttempt }
          : {}),
        ...(origin.linkRefMode ? { linkRefMode: origin.linkRefMode } : {}),
        requiresCodexAppLedger: codexDecision.requiresLedger,
        ...(isManagedOriginSessionLocation(sessionLocation) ? { session: sessionLocation } : {}),
        issuedAtMs: Date.now(),
      },
    });
  } catch (err) {
    logger.warn(`[managed-origin] could not write attestation proof: ${err}`);
    return jsonRes(res, 409, { ok: false, error: 'proof_unavailable' });
  }
  managedOriginOutstandingProofs.set(sessionId, outstanding + 1);
  const cleanupTimer = setTimeout(() => {
    try { unlinkSync(proofPath); } catch { /* expired/already gone */ }
    const remaining = (managedOriginOutstandingProofs.get(sessionId) ?? 1) - 1;
    if (remaining > 0) managedOriginOutstandingProofs.set(sessionId, remaining);
    else managedOriginOutstandingProofs.delete(sessionId);
  }, MANAGED_ORIGIN_PROOF_TTL_MS + 1_000);
  cleanupTimer.unref?.();
  return jsonRes(res, 200, { ok: true });
}

ipcRoute('POST', MANAGED_ORIGIN_ATTEST_ROUTE, async (req, res) => {
  // This counter is acquired before parsing or capability lookup.  Per-session
  // proof quotas cannot protect the unauthenticated slow-body phase because a
  // session id is not trustworthy until the complete request has been read.
  if (managedOriginPreauthInFlight >= MANAGED_ORIGIN_ATTEST_MAX_PREAUTH_IN_FLIGHT) {
    closeUntrustedRequestAfterResponse(req, res);
    return jsonRes(res, 429, { ok: false, error: 'too_many_attestation_requests' });
  }
  managedOriginPreauthInFlight += 1;
  try {
    await handleManagedOriginAttestation(req, res);
  } finally {
    managedOriginPreauthInFlight -= 1;
  }
});

const requestBytedcliBrokers = new WeakMap<IncomingMessage, BytedcliBroker>();
ipcRoute('POST', BYTEDCLI_EXEC_ROUTE, (req, res) => requestBytedcliBrokers.get(req)!.handle(req, res));

/** Sticky host session fence: disabling the live policy cannot reopen a
 * ByteCloud export to a process launched under strict policy. */
function strictBytecloudExportRefused(sessionId: string, appId?: string): boolean {
  const ds = findActiveBySessionId(sessionId);
  const row = ds?.session ?? sessionStore.getOwnedSession(sessionId);
  if (ds && bytedcliSessionWasStrict(ds) || row?.bytecloudBrokerStrict || bytecloudExportBlocked(config.session.dataDir, sessionId)) return true;
  try {
    const policy = getBot(ds?.larkAppId ?? appId ?? row?.larkAppId ?? '').config.triggerUserAuth;
    if (!bytecloudBrokerEnabled(policy)) return false;
    if (ds) markBytedcliStrictSession(ds);
    try {
      bytecloudExportBlocked(config.session.dataDir, sessionId, policy);
      if (ds) sessionStore.updateSession(ds.session);
    } catch { /* Refuse even if durable storage is unavailable. */ }
    return true;
  } catch { return false; }
}

// Like current-actor, even a host-signed request must prove the live socket peer.
// This route does not resolve a human identity or grant an action permission.
ipcRoute('POST', CURRENT_EXECUTION_ROUTE, async (req, res) => {
  const blocked = { schema: CURRENT_EXECUTION_SCHEMA, status: 'blocked', error: 'current_execution_unverified' };
  let body: unknown;
  let rawBody: Buffer;
  try { const parsed = await readBoundedJsonBodyWithRaw(req, 1024, 1000); body = parsed.body; rawBody = parsed.raw; }
  catch (error) {
    if (error instanceof IpcBodyTooLargeError || error instanceof IpcBodyTimeoutError) {
      closeUntrustedRequestAfterResponse(req, res);
    }
    return jsonRes(res, error instanceof IpcBodyTooLargeError ? 413 : 400, blocked);
  }
  const sessionId = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).sessionId : undefined;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) return jsonRes(res, 400, blocked);
  // Opt-in, so a CLI with the original strict key check never sees new keys.
  const fields = (body as Record<string, unknown>).fields;
  const includeOrigin = Array.isArray(fields) && fields.includes(CURRENT_EXECUTION_ORIGIN_FIELD);
  const peer = await resolveProtectedExecutionPeer(req, rawBody, sessionId, 'current-execution', findActiveBySessionId);
  if (!peer.ok || peer.current?.() === false) return jsonRes(res, 403, blocked);
  const document = resolveDaemonCurrentExecution(
    { sessionId, peer: peer.peer, findSession: findActiveBySessionId },
    { includeOrigin, includeCli: Array.isArray(fields) && fields.includes(CURRENT_EXECUTION_CLI_FIELD),
      cliExecution: ds => sessionCliExecutionInfo(ds, getBot(ds.larkAppId).config,
        getDashboardAdminOpenIds(ds.larkAppId)) },
  );
  if (Array.isArray(fields) && fields.includes(CURRENT_EXECUTION_GIT_WEBHOOK_FIELD)) {
    // An independent background job retains its existing credentials even
    // while the parent session executes a different person's Webhook.
    const background = resolveRegisteredBackgroundContext({
      sessionDataDir: config.session.dataDir, sessionId, peer: peer.peer,
    });
    if (background) return jsonRes(res, 200, { sessionId, larkAppId: background.larkAppId, gitTurn: 'legacy' });
    if (!document) {
      const ds = findActiveBySessionId(sessionId);
      const turnId = ds?.managedTurnOrigin?.turnId;
      if (ds && turnId && isWebhookCredentialTurn(turnId)) {
        const before = webhookGitPreDispatchProcesses(ds, turnId);
        if (before && attestPreDispatchGitPeer({ sessionId, peer: peer.peer, findSession: () => ds }, before)) {
          return jsonRes(res, 200, { sessionId, larkAppId: ds.larkAppId, gitTurn: 'legacy' });
        }
      }
      return jsonRes(res, 403, blocked);
    }
    const identityTurn = document.identityTurnId ?? document.turnId;
    const webhook = isWebhookCredentialTurn(document.turnId) || isWebhookCredentialTurn(identityTurn);
    if (webhook && identityTurn !== document.turnId) return jsonRes(res, 403, blocked);
    return jsonRes(res, 200, {
      sessionId, larkAppId: document.larkAppId, gitTurn: webhook ? document.turnId : 'legacy',
    });
  }
  return document ? jsonRes(res, 200, document) : jsonRes(res, 403, blocked);
});

/** One daemon log line per session and refusal kind per minute: a wrapper
 *  retried in a loop must not flood the log, yet the first refusal of a kind
 *  has to be visible without debug logging.
 *
 *  The session id in the request is whatever the caller chose, and an
 *  unproven caller can be any local process. So only a LIVE session's own id
 *  is ever used as a key or printed; every request naming an unknown session
 *  shares one key, and the table drops its oldest entry rather than resetting
 *  the limit of every real session at once. */
const ORIGIN_AUTH_REFUSAL_LOG_INTERVAL_MS = 60_000;
const ORIGIN_AUTH_REFUSAL_LOG_KEYS_MAX = 1_000;
const originAuthRefusalLoggedAt = new Map<string, number>();
/** 区分 loopback peer 校验失败的两类根因（仅用于服务端诊断日志，不改变对外 403 契约）：
 *  - `peer_unresolved`：未能从内核 socket/fd 表解析出唯一持有进程（如 setuid bwrap 下 /proc/<pid>/fd EACCES）
 *  - `peer_lineage_unproven`：已拿到 peer PID，但进程树血缘回溯失败或沙箱叶进程尚未完成证明 */
function describeLoopbackPeerRefusal(input: {
  peer: LoopbackPeerResolution | undefined;
  peerResolveDetail?: string;
  proofRefusal?: string;
}): { reason: 'peer_unresolved' | 'peer_lineage_unproven'; detail?: string } {
  if (!input.peer) {
    return { reason: 'peer_unresolved', detail: input.peerResolveDetail ?? 'peer_not_resolved' };
  }
  if (!input.peer.ok) {
    const detail = input.peerResolveDetail && input.peerResolveDetail !== input.peer.reason
      ? `${input.peer.reason}: ${input.peerResolveDetail}`
      : input.peer.reason;
    return { reason: 'peer_unresolved', detail };
  }
  const detail = input.proofRefusal
    ? `peerPid=${input.peer.peer.pid}; ${input.proofRefusal}`
    : `peerPid=${input.peer.peer.pid}`;
  return { reason: 'peer_lineage_unproven', detail };
}

/** Bounded, rate-limited diagnostic logging for managed-origin / --as user 403
 *  refusals. Never prints unknown caller-supplied sessionIds or capability
 *  tokens, mirroring {@link logIdentityRouteRefusal}. */
function logOriginAuthRefusal(
  requestedSessionId: string,
  route: string,
  reason: string,
  ds?: DaemonSession,
  detail?: string,
): void {
  const live = ds ?? findActiveBySessionId(requestedSessionId);
  const liveSid = live?.session.sessionId;
  const key = `${liveSid ?? ''}\0${route}\0${reason}`;
  const now = Date.now();
  if (now - (originAuthRefusalLoggedAt.get(key) ?? -Infinity) < ORIGIN_AUTH_REFUSAL_LOG_INTERVAL_MS) return;
  originAuthRefusalLoggedAt.delete(key);
  while (originAuthRefusalLoggedAt.size >= ORIGIN_AUTH_REFUSAL_LOG_KEYS_MAX) {
    originAuthRefusalLoggedAt.delete(originAuthRefusalLoggedAt.keys().next().value!);
  }
  originAuthRefusalLoggedAt.set(key, now);
  logger.warn(
    `[origin-auth] refused ${route} for ${liveSid ? liveSid.slice(0, 8) : 'an unknown session'}: ${reason}`
    + `${detail ? ` (${detail})` : ''} `
    + `(hasOrigin=${!!live?.managedTurnOrigin?.turnId} bgTasks=${live?.backgroundTaskCount ?? 0} screen=${live?.lastScreenStatus ?? '-'})`,
  );
}

/** 仅供测试清理 refusal 日志限流缓存。 */
export function resetOriginAuthRefusalLogCache(): void {
  originAuthRefusalLoggedAt.clear();
  identityRefusalLoggedAt.clear();
}

const IDENTITY_REFUSAL_LOG_INTERVAL_MS = 60_000;
const IDENTITY_REFUSAL_LOG_KEYS_MAX = 1_000;
const identityRefusalLoggedAt = new Map<string, number>();
function logIdentityRouteRefusal(requestedSessionId: string, tool: string, reason: string, detail?: string): void {
  const sessionId = findActiveBySessionId(requestedSessionId)?.session.sessionId;
  const key = `${sessionId ?? ''}\0${reason}`;
  const now = Date.now();
  if (now - (identityRefusalLoggedAt.get(key) ?? -Infinity) < IDENTITY_REFUSAL_LOG_INTERVAL_MS) return;
  identityRefusalLoggedAt.delete(key);
  while (identityRefusalLoggedAt.size >= IDENTITY_REFUSAL_LOG_KEYS_MAX) {
    identityRefusalLoggedAt.delete(identityRefusalLoggedAt.keys().next().value!);
  }
  identityRefusalLoggedAt.set(key, now);
  logger.warn(`[trigger-user-auth] refused ${tool} identity for ${sessionId ? sessionId.slice(0, 8) : 'an unknown session'}: ${reason}${detail ? ` (${detail})` : ''}`);
}

const AS_UNAVAILABLE_NATIVE = 'BOTMUX_AS cannot be used here: --as user runs natively with this machine\'s own lark-cli login, not as a person of the turn';

/** Storage model the daemon publishes for a managed session is resolved with
 *  the same predicate (worker-pool.identityStorageModelForDaemonSession) the
 *  worker uses to render the wrapper; they must never disagree for one session.
 *
 *  Every refusal carries a `reason` naming the step that failed, so the wrapper
 *  can tell the person what to do instead of one undifferentiated
 *  `current_execution_unverified`. Before the caller's lineage is proven the
 *  reason only says THAT it is not proven (`peer_unresolved` /
 *  `lineage_unproven`), never anything about the session; the finer reasons
 *  are given only to a proven caller of the current execution. */
ipcRoute('POST', CURRENT_EXECUTION_IDENTITY_ROUTE, async (req, res) => {
  const blocked = (reason: string, extra?: { authorizeUrl?: string }) => ({
    schema: CURRENT_EXECUTION_IDENTITY_SCHEMA, status: 'blocked', error: 'current_execution_unverified', reason,
    ...(extra?.authorizeUrl ? { authorizeUrl: extra.authorizeUrl } : {}),
  });
  const grantDeadline = Date.now() + GRANT_WAIT_CAP_MS;
  let body: unknown;
  let rawBody: Buffer;
  try { const parsed = await readBoundedJsonBodyWithRaw(req, 1024, 1000); body = parsed.body; rawBody = parsed.raw; }
  catch (error) {
    if (error instanceof IpcBodyTooLargeError || error instanceof IpcBodyTimeoutError) {
      closeUntrustedRequestAfterResponse(req, res);
    }
    return jsonRes(res, error instanceof IpcBodyTooLargeError ? 413 : 400, blocked('invalid_request'));
  }
  const record = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown> : undefined;
  const sessionId = typeof record?.sessionId === 'string' && record.sessionId && record.sessionId.length <= 256
    ? record.sessionId : undefined;
  // The Codebase and Bits CLI companions mirror bytedcli's proven identity, so
  // their wrappers use the same proof channel and tool name.
  const identityRouteTools = IDENTITY_ROUTE_TOOLS;
  const toolValue = typeof record?.tool === 'string' ? record.tool : '';
  const tool: IdentityRouteTool | '' = (identityRouteTools as readonly string[]).includes(toolValue)
    ? toolValue as IdentityRouteTool : '';
  const region = record?.region;
  const codebase = record?.codebase;
  const needsCodebase = record?.needsCodebase === true;
  if (!sessionId || !tool || (record?.as !== undefined && typeof record.as !== 'string')
    || (record?.needsCodebase !== undefined && (record.needsCodebase !== true || (tool !== 'bytedcli' && tool !== 'bitscli')))
    || (region !== undefined && (tool !== 'bytedcli' || !isBytedcliIdentityRegion(region)))
    || (codebase !== undefined && (tool !== 'bytedcli' || codebase !== true || region !== undefined))) {
    return jsonRes(res, 400, blocked('invalid_request'));
  }
  const requestedAs = record?.as as string | undefined;
  const strictExport = () => tool !== 'lark-cli' && strictBytecloudExportRefused(sessionId);
  if (strictExport()) return jsonRes(res, 403, blocked('broker_export_disabled'));
  let peerResolveDetail: string | undefined;
  const peer = await resolveProtectedExecutionPeer(req, rawBody, sessionId, 'current-execution-identity', findActiveBySessionId, {
    onRefusal: detail => { peerResolveDetail = detail; },
  });
  if (!peer.ok || peer.current?.() === false) {
    const detail = peer.ok
      ? 'relay_stale'
      : peerResolveDetail && peerResolveDetail !== peer.reason
        ? `${peer.reason}: ${peerResolveDetail}`
        : peer.reason;
    logIdentityRouteRefusal(sessionId, tool, 'peer_unresolved', detail);
    return jsonRes(res, 403, blocked('peer_unresolved'));
  }
  let proofRefusal: string | undefined;
  const document = resolveDaemonCurrentExecution({
    sessionId, peer: peer.peer, findSession: findActiveBySessionId,
    onRefusal: reason => { proofRefusal = reason; },
  });
  const refuseAs = (reason: 'as_not_speaker' | 'as_unavailable') => {
    logIdentityRouteRefusal(sessionId, tool, reason);
    return jsonRes(res, 403, blocked(reason));
  };
  // A detached background job runs for the person who registered it: nobody else can be named.
  if (!document && requestedAs !== undefined) return refuseAs('as_unavailable');
  if (document) {
    const ds = findActiveBySessionId(sessionId);
    if (!ds) return jsonRes(res, 403, blocked('lineage_unproven'));
    // The caller is proven to be the current execution; only the session's
    // identity model keeps it from its identity. Say which half.
    const modelRefusal = identityModelRefusalReason(ds);
    if (modelRefusal) {
      logIdentityRouteRefusal(sessionId, tool, modelRefusal);
      return jsonRes(res, 403, blocked(modelRefusal));
    }
    const identityTurnId = document.identityTurnId ?? document.turnId;
    const initialOrigin = ds.managedTurnOrigin;
    const initialDelegation = currentLarkToolDelegation(config.session.dataDir, sessionId, identityTurnId);
    const botActorOwnerRequired = requestedAs === undefined && !initialDelegation
      && hasConfiguredBotOwnerAttestation(initialOrigin?.trustedCaller);
    const botActorOwner = botActorOwnerRequired
      ? liveBotActorOwnerForOrigin(ds, initialOrigin) : undefined;
    if (botActorOwnerRequired && !botActorOwner) {
      clearConfiguredBotOwnerTurnIdentity(sessionId, identityTurnId);
      return jsonRes(res, 403, blocked('lineage_unproven'));
    }
    // Without `BOTMUX_AS` the call runs as the turn principal; the speakers of the turn only validate a named one.
    let policy: TriggerUserAuthConfig | undefined;
    try { policy = getBot(ds.larkAppId).config.triggerUserAuth; } catch { /* bot missing: nothing is governed */ }
    if (!allowsPersonalIdentityForTurn(identityTurnId, policy)) return jsonRes(res, 403, blocked('unattended_turn'));
    const governed = governedSpeakers({
      policy, tool, sessionDataDir: config.session.dataDir, sessionId,
      origin: { identityTurnId, speakers: ds.managedTurnOrigin?.speakers },
    });
    const principal = botActorOwner
      ? { openId: botActorOwner.openId, turnId: identityTurnId }
      : initialOrigin?.callerOpenId
        ? { openId: initialOrigin.callerOpenId, turnId: identityTurnId } : undefined;
    const choice = chooseTurnSpeaker(principal, governed, requestedAs);
    // No speakers here (capability off, unattended or delegated turn): nobody can be named; otherwise the name is not among them.
    if (!choice.ok) return refuseAs(governed ? 'as_not_speaker' : 'as_unavailable');
    const speakerTurnId = choice.speaker?.turnId ?? identityTurnId;
    // A workflow handoff's delegation is re-checked on every use: once its
    // attempt ended or it was withdrawn, this turn's tool refuses from now on
    // (even if the stop never reached this daemon).
    const delegation = initialDelegation;
    if (delegation?.workflowHandoff && delegation.denialReason === 'delegation_inactive') {
      publishDelegationRefusal({
        sessionDataDir: config.session.dataDir, sessionId, turnId: identityTurnId,
        tool: tool === 'codebase' || tool === 'bitscli' ? 'bytedcli' : tool, delegated: delegation, storageModel: 'proven',
      });
    }
    // A refusal published when the turn was prepared — the platform was
    // unreachable, or the person had not authorized yet — gets another chance
    // on this call (rate-limited per refusal kind, CAS-guarded).
    // The Codebase and Bits companions are published together with bytedcli.
    //
    // The policy is passed as a READER, not a config: a Dashboard edit replaces
    // the whole bot config object, so anything captured here would be a stale
    // snapshot that cannot see a change made while the re-ask is in flight —
    // exactly the window in which the answer gets published.
    const liveAppId = ds.larkAppId;
    const dataDir = config.session.dataDir;
    const currentPolicy = () => getBot(liveAppId).config.triggerUserAuth;
    const worker = ds.worker;
    const originCapability = ds.managedTurnOrigin?.capability;
    const callerOpenId = initialOrigin?.callerOpenId;
    const executionStillCurrent = () => {
      if (strictExport()) return false;
      const origin = ds.managedTurnOrigin;
      if (findActiveBySessionId(sessionId) !== ds || ds.worker !== worker || !worker
        || worker.killed || worker.connected === false || ds.workerGeneration !== document.workerGeneration
        || !origin || origin.turnId !== document.turnId
        || (origin.identityTurnId ?? origin.turnId) !== identityTurnId
        || origin.capability !== originCapability || origin.callerOpenId !== callerOpenId
        || origin.dispatchAttempt !== document.dispatchAttempt) return false;
      if (botActorOwnerRequired && (currentLarkToolDelegation(dataDir, sessionId, identityTurnId)
        || !hasConfiguredBotOwnerAttestation(origin.trustedCaller)
        || !sameVerifiedBotActorOwner(liveBotActorOwnerForOrigin(ds, origin), botActorOwner))) return false;
      try {
        if (identityModelRefusalReason(ds)) return false;
        if (requestedAs === undefined) return true;
        return governedSpeakers({ policy: currentPolicy(), tool, sessionDataDir: dataDir, sessionId, origin })
          ?.some(speaker => speaker.openId === requestedAs && speaker.turnId === speakerTurnId) ?? false;
      } catch {
        return false;
      }
    };
    if (tool !== 'lark-cli' && (isWebhookCredentialTurn(document.turnId) || isWebhookCredentialTurn(identityTurnId))) {
      if (document.turnId !== identityTurnId || requestedAs !== undefined
        || !capabilityOn(policy, 'bytecloud')) return jsonRes(res, 403, blocked('unattended_turn'));
      const requiresCodebase = tool === 'codebase' || needsCodebase || codebase === true;
      const exchangeUrl = policy?.gitTokenExchangeUrl;
      const webhookExecutionStillCurrent = (): boolean => {
        if (peer.current?.() === false || !executionStillCurrent() || !callerOpenId) return false;
        try {
          const livePolicy = currentPolicy();
          if (!capabilityOn(livePolicy, 'bytecloud') || (requiresCodebase && livePolicy?.gitTokenExchangeUrl !== exchangeUrl)) return false;
          return true;
        } catch {
          return false;
        }
      };
      const env = await renderWebhookToolCredential({
        tool, turnId: identityTurnId, sessionId, dataDir, appId: liveAppId, openId: callerOpenId,
        needsCodebase: requiresCodebase,
        region: region === 'cn' || isBytedcliOverseasRegion(region) ? region : undefined,
        exchangeUrl,
        executionStillCurrent: webhookExecutionStillCurrent,
      });
      if (strictExport()) return jsonRes(res, 403, blocked('broker_export_disabled'));
      if (!webhookExecutionStillCurrent()) {
        return jsonRes(res, 403, blocked('lineage_unproven'));
      }
      return jsonRes(res, 200, {
        schema: CURRENT_EXECUTION_IDENTITY_SCHEMA, status: 'verified',
        sessionId, larkAppId: document.larkAppId, tool, identityTurnId, env,
      });
    }
    await retryTransientTurnIdentity({
      sessionDataDir: config.session.dataDir, sessionId, turnId: speakerTurnId,
      tool: tool === 'codebase' || tool === 'bitscli' ? 'bytedcli' : tool,
      // A bot that no longer exists is "no longer governed": policyStillWants
      // treats a throwing reader as a refusal to publish.
      currentPolicy,
    });
    if (strictExport()) return jsonRes(res, 403, blocked('broker_export_disabled'));
    let env = recallProvenIdentityContent(config.session.dataDir, sessionId, speakerTurnId, tool);
    if (!env) {
      // The turn's identity may still be on its way (a new session's opening
      // turn is republished after the worker reports its model). Wait for that
      // publication instead of refusing as if nothing would ever come.
      await awaitTurnIdentityPublication(config.session.dataDir, sessionId);
      env = recallProvenIdentityContent(config.session.dataDir, sessionId, speakerTurnId, tool);
    }
    const credential = tool === 'codebase' || codebase ? 'codebase' : tool === 'bitscli' ? 'default' : region;
    if (env && credential && !delegation) {
      const refresh = {
        sessionDataDir: dataDir, sessionId, turnId: speakerTurnId, speakerOpenId: choice.speaker?.openId,
        currentPolicy, executionStillCurrent, waitMs: grantDeadline - Date.now(),
      };
      const credentials = tool === 'bitscli' ? ['default', 'codebase'] as const : [credential] as const;
      const renewals = await Promise.all(credentials.map(credential => refreshExpiredPlatformBytedcli({ ...refresh, credential })));
      if (renewals[0] === 'untracked' && isBytedcliOverseasRegion(region)) {
        await retryMissingRegionalGrant({ ...refresh, region });
      }
      if (!executionStillCurrent() || renewals.includes('superseded')) {
        if (botActorOwnerRequired) clearConfiguredBotOwnerTurnIdentity(sessionId, identityTurnId);
        return jsonRes(res, 403, blocked('lineage_unproven'));
      }
      if (renewals.includes('denied')) return jsonRes(res, 403, blocked('bytecloud_grant_denied'));
      const platformUrl = platformAuthorizeUrl() ?? undefined;
      if (renewals.includes('regional_authorization_required')) {
        return jsonRes(res, 403, blocked('bytecloud_region_authorization_required', { authorizeUrl: platformUrl }));
      }
      if (renewals.includes('codebase_authorization_required')) {
        return jsonRes(res, 403, blocked('codebase_grant_authorization_required', { authorizeUrl: platformUrl }));
      }
      env = recallProvenIdentityContent(dataDir, sessionId, speakerTurnId, tool);
      const consent = renewals.includes('consent_missing');
      if (consent || renewals.includes('not_authorized')) {
        // Refuse this command without overwriting the turn's other credentials.
        // The existing wrapper flow can ask the platform for authorization.
        const hint = t(consent ? 'trigger_user_auth.denied_platform_consent' : 'trigger_user_auth.denied_platform_login',
          { tool, provider: 'ByteCloud' }, localeForBot(liveAppId));
        env = renderIdentityEnv({ tool, mode: 'denied', turnId: speakerTurnId,
          openId: choice.speaker?.openId, message: `${hint}\n${reasonTag(consent ? 'platform_consent_missing' : 'platform_not_authorized')}` });
      } else if (renewals.includes('unavailable') || (tool === 'bitscli' && hasExpiredPlatformBitscliCredential(refresh))) {
        return jsonRes(res, 503, blocked('bytecloud_grant_unavailable'));
      }
    }
    if (env && tool === 'lark-cli') {
      const renewed = await refreshPlatformLarkGrant({
        sessionDataDir: dataDir, sessionId, turnId: speakerTurnId, speakerOpenId: choice.speaker?.openId,
        currentPolicy, executionStillCurrent, waitMs: grantDeadline - Date.now(),
      });
      if (renewed === 'superseded' || (renewed !== 'untracked' && !executionStillCurrent())) {
        if (botActorOwnerRequired) clearConfiguredBotOwnerTurnIdentity(sessionId, identityTurnId);
        return jsonRes(res, 403, blocked('lineage_unproven'));
      }
      if (renewed === 'unavailable') return jsonRes(res, 503, blocked('lark_grant_unavailable'));
      if (renewed === 'denied') return jsonRes(res, 403, blocked('lark_grant_denied'));
      if (renewed === 'ready') env = recallProvenIdentityContent(dataDir, sessionId, speakerTurnId, tool);
      if (renewed === 'not_authorized' || renewed === 'consent_missing') {
        const consent = renewed === 'consent_missing';
        const locale = localeForBot(liveAppId);
        const hint = t(consent ? 'trigger_user_auth.denied_platform_consent' : 'trigger_user_auth.denied_platform_login',
          { tool, provider: t('trigger_user_auth.provider_lark', undefined, locale) }, locale);
        env = renderIdentityEnv({ tool, mode: 'denied', turnId: speakerTurnId, openId: choice.speaker?.openId,
          message: `${hint}\n${reasonTag(consent ? 'platform_consent_missing' : 'platform_not_authorized')}` });
      }
    }
    if (strictExport()) return jsonRes(res, 403, blocked('broker_export_disabled'));
    if (!executionStillCurrent()) {
      if (botActorOwnerRequired) clearConfiguredBotOwnerTurnIdentity(sessionId, identityTurnId);
      return jsonRes(res, 403, blocked(botActorOwnerRequired ? 'lineage_unproven' : 'broker_export_disabled'));
    }
    if (env) {
      return jsonRes(res, 200, {
        schema: CURRENT_EXECUTION_IDENTITY_SCHEMA, status: 'verified',
        sessionId, larkAppId: document.larkAppId, tool, identityTurnId: speakerTurnId, env,
      });
    }
    // A named speaker whose material is gone gets the same answer as the default path; a background job cannot be named.
    const detachedFromLive = requestedAs !== undefined ? null : await resolveDetachedScheduledExecutionIdentity({
      sessionDataDir: config.session.dataDir, sessionId, tool, peer: peer.peer,
    });
    if (strictExport()) return jsonRes(res, 403, blocked('broker_export_disabled'));
    if (detachedFromLive) {
      return jsonRes(res, 200, {
        schema: CURRENT_EXECUTION_IDENTITY_SCHEMA, status: 'verified',
        sessionId, larkAppId: detachedFromLive.larkAppId, tool,
        identityTurnId: detachedFromLive.identityTurnId, env: detachedFromLive.env,
      });
    }
    // Lineage is proven, but no identity material exists for this turn (never
    // prepared, collected at a terminal boundary, daemon restart). Distinct
    // from a proof failure so the wrapper denies without confusing the two.
    logIdentityRouteRefusal(sessionId, tool, 'identity_material_unavailable', `turn ${speakerTurnId}`);
    return jsonRes(res, 404, {
      schema: CURRENT_EXECUTION_IDENTITY_SCHEMA, status: 'blocked', error: 'identity_material_unavailable',
    });
  }
  const detached = await resolveDetachedScheduledExecutionIdentity({
    sessionDataDir: config.session.dataDir, sessionId, tool, peer: peer.peer,
  });
  if (strictExport()) return jsonRes(res, 403, blocked('broker_export_disabled'));
  if (detached) {
    return jsonRes(res, 200, {
      schema: CURRENT_EXECUTION_IDENTITY_SCHEMA, status: 'verified',
      sessionId, larkAppId: detached.larkAppId, tool,
      identityTurnId: detached.identityTurnId, env: detached.env,
    });
  }
  // Operator-only detail: which daemon-side precondition of the lineage proof
  // is absent. The caller is not proven, so it gets the coarse reason only.
  const live = findActiveBySessionId(sessionId);
  logIdentityRouteRefusal(sessionId, tool, 'lineage_unproven',
    !live ? 'no active session' : !live.managedTurnOrigin?.turnId ? 'no live turn origin' : proofRefusal ?? 'caller outside the live turn');
  return jsonRes(res, 403, blocked('lineage_unproven'));
});

for (const route of [BACKGROUND_REGISTRATION_ROUTE, BACKGROUND_REVOKE_ROUTE]) {
  ipcRoute('POST', route, async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    let body: Record<string, unknown>;
    try { body = await readBoundedJsonBody(req, 1024, 1000); }
    catch { return jsonRes(res, 400, { error: 'invalid_background_request' }); }
    const allowed = route === BACKGROUND_REGISTRATION_ROUTE ? ['sessionId', 'ttlSeconds'] : ['sessionId', 'jobId'];
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !allowed.includes(key))
      || typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 256
      || (route === BACKGROUND_REGISTRATION_ROUTE && body.ttlSeconds !== undefined
        && (typeof body.ttlSeconds !== 'number' || !Number.isSafeInteger(body.ttlSeconds)))
      || (route === BACKGROUND_REVOKE_ROUTE && (typeof body.jobId !== 'string' || body.jobId.length > 128))) {
      return jsonRes(res, 400, { error: 'invalid_background_request' });
    }
    const peer = await resolveLoopbackPeerProcesses({ remoteAddress: req.socket.remoteAddress,
      remotePort: req.socket.remotePort, localPort: req.socket.localPort });
    if (!peer.ok) return jsonRes(res, 403, { error: 'current_execution_unverified' });
    const input = { sessionDataDir: config.session.dataDir, sessionId: body.sessionId, peer: peer.peer };
    if (route === BACKGROUND_REVOKE_ROUTE) {
      return revokeScheduledBackgroundExecution({ ...input, jobId: body.jobId as string })
        ? jsonRes(res, 200, { ok: true }) : jsonRes(res, 403, { error: 'background_execution_unverified' });
    }
    const job = registerScheduledBackgroundExecution({ ...input,
      ...(body.ttlSeconds !== undefined ? { ttlSeconds: body.ttlSeconds as number } : {}) });
    return job ? jsonRes(res, 200, { ok: true, jobId: job.id, sessionId: job.sessionId,
      larkAppId: job.appId, pid: job.root.pid, expiresAt: job.expiresAt })
      : jsonRes(res, 403, { error: 'background_execution_unverified' });
  });
}

ipcRoute('POST', CURRENT_ACTOR_ROUTE, async (req, res) => {
  let body: { sessionId?: unknown; expectedScheduledTurnId?: unknown };
  let rawBody: Buffer;
  try {
    const parsed = await readBoundedJsonBodyWithRaw<typeof body>(req, 1_024, 1_000);
    body = parsed.body; rawBody = parsed.raw;
  } catch (err) {
    if (err instanceof IpcBodyTooLargeError || err instanceof IpcBodyTimeoutError) {
      closeUntrustedRequestAfterResponse(req, res);
    }
    return jsonRes(res, err instanceof IpcBodyTooLargeError ? 413 : 400, {
      schema: 'botmux.current-actor.v2',
      status: 'blocked',
      error: 'current_actor_unverified',
    });
  }
  const sessionId = typeof body.sessionId === 'string' && body.sessionId.length <= 256
    ? body.sessionId
    : '';
  const expectedScheduledTurnId = typeof body.expectedScheduledTurnId === 'string'
    && body.expectedScheduledTurnId.length <= 256
    ? body.expectedScheduledTurnId
    : undefined;
  const peer = await resolveProtectedExecutionPeer(req, rawBody, sessionId, 'current-actor', findActiveBySessionId);
  if (!sessionId || !peer.ok || peer.current?.() === false) {
    return jsonRes(res, 403, {
      schema: 'botmux.current-actor.v2',
      status: 'blocked',
      error: 'current_actor_unverified',
    });
  }
  const result = await resolveDaemonCurrentActor({
    sessionId,
    peer: peer.peer,
    findSession: findActiveBySessionId,
    scheduledControlActorMode: ds => {
      try { return configuredCliExecutionMode(getBot(ds.larkAppId).config); }
      catch { return 'managed'; }
    },
    botActorOwnerPolicy: ds => {
      try { return getBot(ds.larkAppId).config.triggerUserAuth; }
      catch { return undefined; }
    },
    blockedOpenIds: ds => {
      try { return getBot(ds.larkAppId).resolvedBlockedUsers; }
      catch { return undefined; }
    },
    ...(expectedScheduledTurnId ? { expectedScheduledTurnId } : {}),
  });
  return result.ok
    ? jsonRes(res, 200, result.document)
    : jsonRes(res, 403, {
        schema: 'botmux.current-actor.v2',
        status: 'blocked',
        error: result.error,
      });
});

// ─── Session list / detail ─────────────────────────────────────────────────
// Row shape + composers live in dashboard-rows.ts so worker-pool can publish
// SessionRow events without importing this module (which would create a cycle:
// worker-pool → dashboard-ipc-server → worker-pool).

export type { SessionRow };
export { composeRowFromActive, composeRowFromClosed, composeRowFromPersistedActive };

// Re-export setBotName for backwards-compatible imports (daemon.ts).  Both
// callers (this module's cachedBotName + dashboard-rows' cachedBotName) need
// to be primed; here we forward to the rows module which is the canonical
// holder.
export function setBotName(name: string): void { setRowsBotName(name); }

function composeActiveDashboardRow(ds: DaemonSession, opts?: DashboardRowOptions): SessionRow {
  const row = composeRowFromActive(ds, opts);
  // Bulk snapshots deliberately skip native transcript reads. Merge only the
  // remembered last-published usage so GET hydration and SSE replay cannot
  // erase live values; an empty/restarted baseline keeps the empty bulk row.
  return opts?.includeTokenUsage === false
    ? projectRememberedSessionUsage(ds, row)
    : row;
}

function composeDashboardSessionRows(
  opts?: DashboardRowOptions,
  canonicalSessions?: Session[],
): SessionRow[] {
  if (canonicalSessions) {
    const activeById = new Map(
      listActiveSessions().map(ds => [ds.session.sessionId, ds]),
    );
    return canonicalSessions.map(session => {
      const live = activeById.get(session.sessionId);
      return live && session.status === 'active'
        ? composeActiveDashboardRow(live, opts)
        : session.status === 'active'
          ? composeRowFromPersistedActive(session, opts)
          : composeRowFromClosed(session, opts);
    });
  }
  const active = listActiveSessions().map((ds) => composeActiveDashboardRow(ds, opts));
  const activeIds = new Set(active.map(row => row.sessionId));
  const persisted = sessionStore.listSessions();
  const unregisteredActive = persisted
    .filter(session => session.status === 'active' && !activeIds.has(session.sessionId))
    .map(session => composeRowFromPersistedActive(session, opts));
  const closed = persisted
    .filter(session => session.status === 'closed' && !activeIds.has(session.sessionId))
    .map(session => composeRowFromClosed(session, opts));
  return [...active, ...unregisteredActive, ...closed];
}

// The daemon's own larkAppId, primed at startup. Required for the groups
// endpoints below which proxy calls into groups-store on this bot's behalf.
let cachedLarkAppId = '';
export function setLarkAppId(id: string): void { cachedLarkAppId = id; }

const HOSTED_LARK_BODY_LIMIT = 17 << 20;

async function readHostedLarkBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > HOSTED_LARK_BODY_LIMIT) throw new HostedLarkDeliveryError('hosted_delivery_body_too_large');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function readHostedImageBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > 10 * 1024 * 1024) return null;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

ipcRoute('POST', HOSTED_LARK_IMAGE_UPLOAD_IPC_PATH, async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { error: 'trusted_host_required' });
  if (!cachedLarkAppId) return jsonRes(res, 503, { error: 'hosted_ingress_not_ready' });
  try {
    if (getBot(cachedLarkAppId).config.larkTransport?.mode !== 'hosted') {
      return jsonRes(res, 409, { error: 'hosted_binding_changed' });
    }
  } catch {
    return jsonRes(res, 409, { error: 'hosted_binding_changed' });
  }
  if (req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/octet-stream') {
    return jsonRes(res, 415, { error: 'hosted_image_requires_octet_stream' });
  }
  const png = await readHostedImageBody(req);
  if (!png || png.length < 8 || !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return jsonRes(res, 400, { error: 'invalid_png' });
  }
  try {
    const uploaded = await getBotUploadClient(cachedLarkAppId).im.v1.image.create({
      data: { image_type: 'message', image: png },
    });
    const imageKey = (uploaded as { image_key?: unknown })?.image_key;
    if (typeof imageKey !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(imageKey)) {
      return jsonRes(res, 502, { error: 'hosted_image_upload_failed' });
    }
    return jsonRes(res, 200, { ok: true, imageKey });
  } catch {
    // Upstream errors can echo request/config material; keep them out of this
    // worker-facing response and let the normal screenshot retry policy run.
    return jsonRes(res, 502, { error: 'hosted_image_upload_failed' });
  }
});

ipcRoute('POST', HOSTED_LARK_DELIVERY_IPC_PATH, async (req, res) => {
  // Keep the explicit marker as a second boundary for lightweight/dev servers.
  // This route is deliberately absent from routeHasNarrowUntrustedAuth.
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { error: 'trusted_host_required' });
  }
  if (!cachedLarkAppId) {
    return jsonRes(res, 503, { status: 'retry', error: 'hosted_ingress_not_ready', retryAfterMs: 500 });
  }
  let hosted = false;
  try {
    hosted = getBot(cachedLarkAppId).config.larkTransport?.mode === 'hosted';
  } catch { /* an unknown target is a binding conflict, not an event acceptance */ }
  if (!hosted) return jsonRes(res, 409, { status: 'conflict', error: 'hosted_binding_changed' });

  let body: Buffer;
  try {
    body = await readHostedLarkBody(req);
  } catch {
    return jsonRes(res, 413, { error: 'hosted_delivery_body_too_large' });
  }
  let parsed: ReturnType<typeof parseHostedLarkEnvelope>;
  try {
    parsed = parseHostedLarkEnvelope(body);
  } catch (error) {
    if (error instanceof HostedLarkDeliveryError) {
      return jsonRes(res, error.statusCode, { error: error.code });
    }
    throw error;
  }
  if (parsed.envelope.appId !== cachedLarkAppId) {
    return jsonRes(res, 409, { status: 'conflict', error: 'hosted_event_app_mismatch' });
  }
  if (req.headers[HOSTED_LARK_TURN_PROOF_INVALID_HEADER] === '1') {
    // The Dashboard's authenticated route verified a bad/missing proof key.
    // Remove only the credential source; eventBytes and ordinary UI stay intact.
    delete parsed.envelope.turnProof;
    delete parsed.envelope.turnGrantId;
  }
  const result = await deliverHostedLarkEnvelope(cachedLarkAppId, parsed);
  if (result.status === 'conflict') return jsonRes(res, 409, result);
  if (result.status === 'retry') return jsonRes(res, 503, result);
  if (parsed.envelope.eventType === HOSTED_LARK_CARD_EVENT_TYPE) {
    return jsonRes(res, 200, {
      status: 'accepted',
      response: hostedCardResponse(result.response),
    });
  }
  return jsonRes(res, 200, { status: result.status });
});

export type CardClickTurnPostResult =
  | { ok: true; messageId: string; exp: number }
  | { ok: false; status: number; error: string };

let cardClickTurnPoster: ((larkAppId: string, body: unknown) => Promise<CardClickTurnPostResult>) | null = null;

/** Daemon injects the signer that posts a single-use card into a chat. */
export function setCardClickTurnPoster(
  poster: ((larkAppId: string, body: unknown) => Promise<CardClickTurnPostResult>) | null,
): void {
  cardClickTurnPoster = poster;
}

let decisionBoardService: DecisionBoardService | null = null;
/** daemon 启动时注入（只有 daemon 进程会写看板；core-only / 测试缺省为 null → 503）。 */
export function setDecisionBoardService(service: DecisionBoardService | null): void { decisionBoardService = service; }

let superAgentService: SuperAgentService | null = null;
/** daemon 启动时注入 Super-Agent 服务。 */
export function setSuperAgentService(service: SuperAgentService | null): void { superAgentService = service; }

ipcRoute('GET', '/api/sessions/:sessionId/turns/:turnId/result', (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { status: 'unavailable', reason: 'trusted_host_required' });
  const url = new URL(req.url ?? '/', 'http://localhost');
  const result = lookupTurnResultRequest(cachedLarkAppId, params.sessionId, params.turnId, url.searchParams);
  return jsonRes(res, result.httpStatus, result.body);
});

async function handleDeviceIsolationActivationRoute(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (body: unknown) => DeviceIsolationDaemonResult | Promise<DeviceIsolationDaemonResult>,
): Promise<void> {
  // Keep this explicit even though production enables the server-wide gate:
  // unit-test/dev servers must not accidentally turn this authority-bearing
  // transition into a bare-loopback endpoint.
  if (!ipcHmacAuthorized(req)) {
    return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  }
  try {
    const body = await readJsonBody(req);
    const result = await handler(body);
    jsonRes(res, result.status, result.body);
  } catch (error) {
    logDeviceIsolationActivationError(error);
    jsonRes(res, 503, { ok: false, error: 'activation_unavailable' });
  }
}

ipcRoute('POST', DEVICE_ISOLATION_PREPARE_PATH, (req, res) =>
  handleDeviceIsolationActivationRoute(req, res, prepareDeviceIsolationActivation));
ipcRoute('POST', DEVICE_ISOLATION_COMMIT_PATH, (req, res) =>
  handleDeviceIsolationActivationRoute(req, res, commitDeviceIsolationActivation));
ipcRoute('POST', DEVICE_ISOLATION_RELEASE_PATH, (req, res) =>
  handleDeviceIsolationActivationRoute(req, res, releaseDeviceIsolationActivation));

// ─── Pending asks (trusted Desktop/dashboard operator only) ─────────────────

ipcRoute('GET', '/api/asks/pending', (req, res) => {
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  }
  const asks = listPendingAsks().map((ask) => ({
    askId: ask.askId,
    sessionId: ask.sessionId,
    larkAppId: ask.larkAppId,
    chatId: ask.chatId,
    rootMessageId: ask.rootMessageId,
    questions: ask.questions,
    deadlineAt: ask.deadlineAt,
    createdAt: ask.createdAt,
  }));
  return jsonRes(res, 200, { asks });
});

ipcRoute('POST', '/api/asks/answer', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  }
  const body = await readJsonBodyOrBadJson<{ askId?: string; selections?: string[][]; by?: string }>(req, res);
  if (body === BAD_JSON) return;
  if (!body.askId || !Array.isArray(body.selections)) {
    return jsonRes(res, 400, { ok: false, error: 'askId_and_selections_required' });
  }
  const snap = getAskSnapshot(body.askId);
  const desktopAllowAlways = !!snap
    && !snap.settled
    && isHookPermissionAsk(snap)
    && body.selections.length === 1
    && Array.isArray(body.selections[0])
    && body.selections[0].length === 1
    && body.selections[0][0] === PERMISSION_ALLOW_ALWAYS_KEY;
  let revertAutoApprove: (() => Promise<void>) | undefined;
  if (desktopAllowAlways) {
    const saved = await setBotAutoApprovePermissionRequests(snap.larkAppId, true);
    if (!saved.ok) {
      return jsonRes(res, 500, { ok: false, error: saved.reason });
    }
    if (saved.changed) {
      const expectedEpoch = saved.epoch;
      revertAutoApprove = async () => {
        const current = getAskSnapshot(snap.askId);
        if (current?.result?.kind === 'answered' && permissionAnswerAllowsAlways(current.result)) return;
        const rollback = await setBotAutoApprovePermissionRequests(snap.larkAppId, false, { expectedEpoch });
        if (!rollback.ok) {
          logger.warn(`[ask:${snap.askId}] failed to rollback autoApprovePermissionRequests for ${snap.larkAppId}: ${rollback.reason}`);
        }
      };
    }
  }
  const outcome = submitAskFromDesktop({
    askId: body.askId,
    selections: body.selections,
    by: typeof body.by === 'string' ? body.by : 'desktop',
  });
  if (outcome !== 'accepted') {
    await revertAutoApprove?.();
    return jsonRes(res, 409, { ok: false, error: outcome });
  }
  return jsonRes(res, 200, { ok: true, outcome });
});

ipcRoute('GET', '/api/execution-capacity', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const { queryExecutionCapacity } = await import('../services/execution-capacity.js');
  try { return jsonRes(res, 200, { receiverBot: cachedLarkAppId, subjects: queryExecutionCapacity(cachedLarkAppId) }); }
  catch { return jsonRes(res, 503, { ok: false, error: 'capacity_store_unavailable' }); }
});

ipcRoute('GET', '/api/sessions', async (req, res) => {
  const includeTaskStatus = includesSessionTaskStatus(new URL(req.url ?? '/', 'http://localhost').searchParams);
  // Runtime active first, then persisted active rows that restore deliberately
  // left detached, then closed history. Persisted-active must never be projected
  // through composeRowFromClosed: teardown uncertainty is not a close.
  if (coordinationModeIsPrimary()) {
    if (!durableSessionListHandler) {
      return jsonRes(res, 503, { ok: false, error: 'durable_primary_unavailable' });
    }
    try {
      const sessions = await durableSessionListHandler();
      return jsonRes(res, 200, {
        sessions: attachSessionTaskStatus(composeDashboardSessionRows(bulkDashboardRowOptions, sessions), includeTaskStatus),
      });
    } catch (error) {
      return jsonRes(res, 503, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return jsonRes(res, 200, { sessions: attachSessionTaskStatus(composeDashboardSessionRows(bulkDashboardRowOptions), includeTaskStatus) });
});

// This route deliberately has NO session-capability/public allowlist entry.
// Recycling multiple sessions requires the existing trusted-host HMAC.
const workspaceRecycleRuntime = new WorkspaceRecycleRuntime({
  appId: () => cachedLarkAppId,
  dataDir: () => config.session.dataDir,
  getSession: id => {
    sessionStore.listSessionsStrict();
    return sessionStore.getOwnedSession(id);
  },
  getRuntime: findActiveBySessionId,
  allSessions: () => sessionStore.loadAllSessionsStrict(config.session.dataDir),
  close: closeSession,
  retireClosed: (id, workspaceRetirement) => sessionStore.closeSession(id, { workspaceRetirement }),
  lifecycleBusy: ds => isSessionTransferring(ds) || isSessionLifecycleInFlight(ds) || hasPendingOrdinaryImDelivery(ds),
  closeResidual: session => mojoCloseResidualForRow(session)?.reason,
  onError: error => logger.warn(`[workspace-recycle] deferred recovery failed: ${String(error)}`),
});

ipcRoute('POST', '/api/workspace-recycle/:action', async (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  if (!['prepare', 'close', 'defer', 'abort'].includes(params.action)) return jsonRes(res, 400, { ok: false, error: 'invalid_recycle_action' });
  const body = await readJsonBody<unknown>(req);
  try { validateRecycleRequest(body); }
  catch (error) { return jsonRes(res, 400, { ok: false, error: String(error) }); }
  try {
    const result = await workspaceRecycleRuntime.perform(params.action as RecycleAction, body);
    return jsonRes(res, result.status === 'deferred' ? 202 : result.ok ? 200 : 409, result);
  } catch (error) {
    return jsonRes(res, 409, { ok: false, error: String(error) });
  }
});

// Host-only, read-only. Reuses the same current talk evaluator as native Ask.
ipcRoute('POST', '/api/sessions/:sessionId/interaction-context', async (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBodyOrBadJson<unknown>(req, res);
  if (body === BAD_JSON) return;
  const { observeInteractionContext } = await import('./interaction-context.js');
  const { evaluateAskAnswerTalk } = await import('../im/lark/event-dispatcher.js');
  try {
    const result = observeInteractionContext({ trustedHost: true, daemonAppId: cachedLarkAppId, sessionId: params.sessionId, body }, {
      findActive(id) {
        const ds = findActiveBySessionId(id);
        return ds ? { ...ds.session, larkAppId: ds.larkAppId, chatType: ds.chatType } : undefined;
      },
      canTalk: evaluateAskAnswerTalk,
    });
    return jsonRes(res, result.status, result.body);
  } catch {
    return jsonRes(res, 503, { ok: false, error: 'interaction_context_unavailable' });
  }
});

// Exact host-installed input bindings. Never added to the session relay allowlist.
ipcRoute('POST', '/api/sessions/:sessionId/input-capture', async (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => undefined);
  if (!body || body.larkAppId !== cachedLarkAppId) return jsonRes(res, 400, { ok: false, error: 'invalid_input_capture_identity' });
  const { getInputCaptureRuntime } = await import('./plugins/input-capture/runtime.js');
  const runtime = getInputCaptureRuntime(cachedLarkAppId);
  if (!runtime) return jsonRes(res, 503, { ok: false, error: 'input_capture_unavailable' });
  try {
    let result: unknown;
    if (body.operation === 'register') result = runtime.register(params.sessionId, body);
    else if (body.operation === 'revoke-set') result = runtime.revokeSet(params.sessionId, body.bindings);
    else if (typeof body.bindingId === 'string' && /^[a-f0-9]{64}$/.test(body.bindingId)) {
      if (body.operation === 'inspect') result = runtime.inspect(params.sessionId, body.bindingId, { after: body.after, through: body.through });
      else if (body.operation === 'revoke' && Number.isSafeInteger(body.expectedRevision) && Number(body.expectedRevision) > 0) {
        result = runtime.revoke(params.sessionId, body.bindingId, Number(body.expectedRevision));
      } else return jsonRes(res, 400, { ok: false, error: 'invalid_input_capture_operation' });
    } else return jsonRes(res, 400, { ok: false, error: 'invalid_input_capture_operation' });
    return jsonRes(res, result ? 200 : 404, { ok: !!result, schemaVersion: 1, result });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const conflict = /^input_capture_(?:identity|anchor|revision|inputs)_conflict$/.test(message);
    const invalid = ['invalid_input_capture_conditions', 'invalid_input_capture_page'].includes(message);
    return jsonRes(res, invalid ? 400 : conflict ? 409 : 503, { ok: false, error: invalid || conflict ? message : 'input_capture_unavailable' });
  }
});

// Host-authenticated, session-bound lookup: callers cannot supply arbitrary paths.
ipcRoute('GET', '/api/sessions/:sessionId/workspace', async (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { error: 'trusted_host_required' });
  const ds = findActiveBySessionId(params.sessionId);
  const persisted = ds?.session ?? sessionStore.listSessions().find(s => s.sessionId === params.sessionId);
  if (!persisted) return jsonRes(res, 404, { error: 'not_found' });
  const workingDir = ds ? ds.workingDir : persisted.workingDir;
  // Match the backend identity published on the dashboard row. In particular,
  // a remote session can retain a local-looking initConfig fallback while its
  // persisted spawn stamp is `riff`/`mojo`; probing that cwd on this host would
  // assign the remote session a false local workspace identity.
  const backend = persisted.backendType;
  const force = new URL(req.url!, 'http://localhost').searchParams.get('force') === '1';
  const workspace = await resolveWorkspace(workingDir ?? '', backend, force);
  jsonRes(res, 200, { workingDir, backendType: backend ?? null, workspace });
});

// Separate from the dashboard/session-row routes: neither dashboard nor the
// session relay forwards this host-only path. No terminal data enters a row.
ipcRoute('GET', OBSERVE_TERMINAL_TAIL_ROUTE, async (req, res, params) => {
  res.setHeader('cache-control', 'no-store');
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { error: 'trusted_host_required' });
  const lines = parseObserveTailLines(params.lines);
  if (lines === undefined) return jsonRes(res, 400, { error: 'invalid_tail_lines' });
  const ds = findActiveBySessionId(params.sessionId);
  const tail = ds ? await readWorkerObserveTerminalTail(ds, lines) : undefined;
  if (tail === undefined) return jsonRes(res, 503, { error: 'terminal_tail_unavailable' });
  jsonRes(res, 200, { lines: tail });
});

ipcRoute('GET', '/api/session-tag', (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const sessionId = url.searchParams.get('sessionId') ?? '';
  const ds = sessionId ? findActiveBySessionId(sessionId) : undefined;
  const trustedHost = isTrustedHostIpcRequest(req);
  const session = ds?.session ?? (trustedHost && sessionId ? sessionStore.getOwnedSession(sessionId) : undefined);
  const attemptHeader = req.headers['x-botmux-origin-attempt'];
  const parsedAttempt = typeof attemptHeader === 'string' ? Number(attemptHeader) : NaN;
  const decision = authorizeSessionScopedIpc({
    trustedHost,
    sessionExists: !!ds || (trustedHost && !!session),
    receiverSession: !!ds?.session.vcMeetingReceiver,
    allowReceiver: true,
    sessionId,
    liveOrigin: ds?.managedTurnOrigin,
    claimedCapability: typeof req.headers['x-botmux-origin-capability'] === 'string'
      ? req.headers['x-botmux-origin-capability'] : undefined,
    claimedTurnId: typeof req.headers['x-botmux-origin-turn-id'] === 'string'
      ? req.headers['x-botmux-origin-turn-id'] : undefined,
    claimedDispatchAttempt: Number.isSafeInteger(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : undefined,
  });
  if (!decision.ok) return jsonRes(res, 403, { ok: false, error: decision.error });
  if (!session || !cachedLarkAppId || session.larkAppId !== cachedLarkAppId) {
    return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  }
  return jsonRes(res, 200, { ok: true, sessionId, sessionTag: sessionTagSnapshot(session) });
});

// One snapshot per daemon also serves a bulk CLI preview.
ipcRoute('GET', '/api/sessions/suspend-preview', (req, res) => {
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  }
  const sessions = listActiveSessions().map(ds => ({
    sessionId: ds.session.sessionId,
    plan: planManualSuspend(ds).kind,
  }));
  return jsonRes(res, 200, { ok: true, sessions });
});

ipcRoute('GET', '/api/sessions/:sessionId', (_req, res, params) => {
  const ds = findActiveBySessionId(params.sessionId);
  if (ds) return jsonRes(res, 200, { session: composeRowFromActive(ds) });
  const persisted = sessionStore.listSessions().find(s => s.sessionId === params.sessionId);
  if (persisted) {
    return jsonRes(res, 200, {
      session: persisted.status === 'active'
        ? composeRowFromPersistedActive(persisted)
        : composeRowFromClosed(persisted),
    });
  }
  jsonRes(res, 404, { error: 'not_found' });
});

const topicIdResolveInFlight = new Map<string, Promise<{ ok: boolean; status: string }>>();
const topicIdResolveCooldownUntil = new Map<string, number>();
const TOPIC_ID_RESOLVE_COOLDOWN_MS = 5 * 60_000;

ipcRoute('POST', '/api/sessions/:sessionId/resolve-thread-id', async (_req, res, params) => {
  const sessionId = params.sessionId;
  const existing = topicIdResolveInFlight.get(sessionId);
  if (existing) return jsonRes(res, 200, await existing);
  const task = (async () => {
    const session = findOwnedSessionRecord(sessionId);
    if (!session) return { ok: false, status: 'not_found' };
    if (session.scope !== 'thread' || !/^om_[A-Za-z0-9_-]+$/.test(session.rootMessageId)) {
      return { ok: true, status: 'ineligible' };
    }
    if (isNativeTopicId(session.larkThreadId)) return { ok: true, status: 'already_present' };
    if ((topicIdResolveCooldownUntil.get(sessionId) ?? 0) > Date.now()) return { ok: true, status: 'unresolved' };
    let nativeId: string | null;
    try {
      nativeId = await getMessageThreadId(session.larkAppId || cachedLarkAppId, session.rootMessageId);
    } catch {
      topicIdResolveCooldownUntil.set(sessionId, Date.now() + TOPIC_ID_RESOLVE_COOLDOWN_MS);
      return { ok: false, status: 'unresolved' };
    }
    // Re-read after the remote call: a normal inbound event may have filled it.
    const current = findOwnedSessionRecord(sessionId);
    if (!current) return { ok: false, status: 'not_found' };
    if (isNativeTopicId(current.larkThreadId)) return { ok: true, status: 'already_present' };
    if (!fillNativeTopicId(current, 'thread', nativeId)) {
      topicIdResolveCooldownUntil.set(sessionId, Date.now() + TOPIC_ID_RESOLVE_COOLDOWN_MS);
      return { ok: true, status: 'unresolved' };
    }
    sessionStore.updateSession(current);
    publishNativeTopicLinkPatchForSession(current);
    topicIdResolveCooldownUntil.delete(sessionId);
    return { ok: true, status: 'resolved' };
  })();
  topicIdResolveInFlight.set(sessionId, task);
  try { return jsonRes(res, 200, await task); } finally { topicIdResolveInFlight.delete(sessionId); }
});

/** Low-frequency card-display read used by `botmux send`. Keeping the
 * transcript reader and per-bot visibility decision in the resident daemon
 * preserves its incremental cache and live config instead of making every
 * short-lived CLI process rescan the Session or guess from sandboxed files. */
ipcRoute('GET', '/api/sessions/:sessionId/usage', (_req, res, params) => {
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { error: 'not_found' });
  jsonRes(res, 200, { usage: getDaemonReplyCardUsageSnapshot(ds) });
});

/** Reply rendering owns policy and timing; native /usage stays data-only. */
ipcRoute('GET', '/api/sessions/:sessionId/reply-render-snapshot', (req, res, params) => {
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { error: 'not_found' });
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const turnId = query.get('turnId') ?? undefined;
  const rawAttempt = query.get('dispatchAttempt');
  const dispatchAttempt = rawAttempt === null ? undefined : Number(rawAttempt);
  if (dispatchAttempt !== undefined && (!Number.isSafeInteger(dispatchAttempt) || dispatchAttempt < 1)) {
    return jsonRes(res, 400, { error: 'invalid_dispatch_attempt' });
  }
  jsonRes(res, 200, { snapshot: getDaemonReplyCardRenderSnapshot(ds, { turnId, dispatchAttempt }) });
});

/** Cross-process ordering barrier. It creates only this accepted turn's native
 * thinking display; the CLI keeps the existing answer publication lock/UUID. */
ipcRoute('POST', '/api/sessions/:sessionId/reply-card-ready', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds || ds.session.status === 'closed' || ds.larkAppId !== cachedLarkAppId) {
    return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  }
  const turnId = body?.expectedTurnId;
  const attempt = body?.dispatchAttempt;
  const boundAttempt = typeof turnId === 'string' ? replyCardDispatchAttempt(ds, turnId) : undefined;
  if (attempt !== boundAttempt) return jsonRes(res, 409, { ok: false, error: 'reply_attempt_changed' });
  const turnMatchesSession = (target: typeof ds | undefined): boolean => {
    if (!target || typeof turnId !== 'string') return false;
    if (turnId === target.currentTurnId) return true;
    if (sameMergedTurnGroup(target, turnId, target.currentTurnId)) return true;
    // Allow the still-running capturing turn while a queued follow-up awaits it,
    // but never an already-terminated turn whose stale captureIdentity has not
    // yet been replaced by a newer write.
    if (target.replyCardRunningTurnId !== turnId
      || target.terminalIdentityTurnIds?.has(turnId)
      || (target.lastTurnTerminalTurnId === turnId && target.lastTurnTerminalDispatchAttempt === attempt)) {
      return false;
    }
    const capture = currentCaptureIdentity(target);
    return capture?.turnId === turnId && capture.dispatchAttempt === attempt;
  };
  if (typeof turnId !== 'string' || !turnMatchesSession(ds)
    || (attempt !== undefined && (!Number.isSafeInteger(attempt) || Number(attempt) < 1))) {
    return jsonRes(res, 409, { ok: false, error: 'reply_turn_changed' });
  }
  const nativeThinkingVisible = await prepareReplyCardNativeThinking(ds, turnId, attempt as number | undefined);
  const current = findActiveBySessionId(params.sessionId);
  if (!sessionCliIpcAuth(req, current, params.sessionId, body).ok || (current && replyCardDispatchAttempt(current, turnId) !== attempt)) {
    return jsonRes(res, 409, { ok: false, error: 'reply_attempt_changed' });
  }
  if (current !== ds || !turnMatchesSession(current) || current?.session.status === 'closed') {
    return jsonRes(res, 409, { ok: false, error: 'reply_turn_changed' });
  }
  // The CLI persists this with the barrier; absent (older daemon) means the
  // answer card keeps showing progress.
  return jsonRes(res, 200, { ok: true, nativeThinkingVisible: nativeThinkingVisible === true });
});

/** Session-bound single-message delivery through the primary durable outbox.
 * The short-lived CLI never receives store credentials or a lease proof. */
ipcRoute('POST', '/api/sessions/:sessionId/durable-send', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req)
    .catch(() => undefined);
  if (!body) return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds || ds.session.status === 'closed') {
    return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  }
  if (!durableSessionSendHandler) {
    return jsonRes(res, 409, { ok: false, error: 'durable_primary_unavailable' });
  }
  const target = body.target;
  const hookContext = body.hookContext;
  if (typeof body.turnId !== 'string'
      || typeof body.content !== 'string'
      || typeof body.msgType !== 'string'
      || typeof body.providerUuid !== 'string'
      || !target || typeof target !== 'object' || Array.isArray(target)
      || (hookContext !== undefined
        && (!hookContext || typeof hookContext !== 'object' || Array.isArray(hookContext)))) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_durable_send' });
  }
  try {
    const result = await durableSessionSendHandler({
      daemonSession: ds,
      turnId: body.turnId,
      ...(ds.managedTurnOrigin?.turnId === body.turnId
        ? { frozenScheduledTurnId: body.turnId }
        : {}),
      target: target as DurableLarkOutboxTarget,
      content: body.content,
      msgType: body.msgType,
      providerUuid: body.providerUuid,
      ...(hookContext === undefined ? {} : { hookContext: hookContext as Record<string, unknown> }),
    });
    return result.kind === 'delivered'
      ? jsonRes(res, 200, { ok: true, ...result })
      : jsonRes(res, 409, { ok: false, ...result });
  } catch (error) {
    return jsonRes(res, 409, {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/** Register model-visible history/quoted result URLs against the exact live
 * turn. Identity and mode are daemon-owned; the body carries source data only. */
ipcRoute('POST', '/api/sessions/:sessionId/link-refs/register', async (req, res, params) => {
  let body: unknown;
  try {
    body = await readJsonBody(req, LINK_REF_REGISTER_MAX_BODY_BYTES);
  } catch (error) {
    return jsonRes(
      res,
      error instanceof JsonBodyTooLargeError ? 413 : 400,
      { ok: false, error: error instanceof JsonBodyTooLargeError ? 'body_too_large' : 'bad_json' },
    );
  }
  const record = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, record);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds || ds.session.status === 'closed') {
    return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  }
  const parsed = parseLinkRefRegistrationBody(body);
  if (!parsed.ok) return jsonRes(res, 400, { ok: false, error: 'invalid_link_ref_source' });

  const origin = ds.managedTurnOrigin;
  if (!origin?.turnId) {
    return jsonRes(res, 409, { ok: false, error: 'no_active_turn' });
  }
  const mode = origin.linkRefMode;
  if (mode !== 'observe' && mode !== 'enabled') {
    return jsonRes(res, 200, { ok: true, stats: emptyLinkRefExtractionStats() });
  }

  try {
    const result = getLinkRefRuntime()?.registerSources({
      key: {
        appId: ds.larkAppId,
        sessionId: params.sessionId,
        turnId: origin.turnId,
        ...(origin.dispatchAttempt !== undefined
          ? { dispatchAttempt: origin.dispatchAttempt }
          : {}),
      },
      mode,
      sources: [parsed.source],
    });
    return jsonRes(res, 200, {
      ok: true,
      ...(result?.companion ? { companion: result.companion } : {}),
      stats: result?.stats ?? emptyLinkRefExtractionStats(),
    });
  } catch {
    return jsonRes(res, 200, { ok: true, stats: emptyLinkRefExtractionStats() });
  }
});

/** Expand outbound LinkRefs against the daemon-owned exact live turn. The
 * caller supplies presentation data only; identity, mode and ledger access are
 * derived from the authenticated session. */
ipcRoute('POST', '/api/sessions/:sessionId/link-refs/resolve', async (req, res, params) => {
  let body: unknown;
  try {
    body = await readJsonBody(req, LINK_REF_RESOLVE_MAX_BODY_BYTES);
  } catch (error) {
    return jsonRes(
      res,
      error instanceof JsonBodyTooLargeError ? 413 : 400,
      { ok: false, error: error instanceof JsonBodyTooLargeError ? 'link_ref_limit_exceeded' : 'bad_json' },
    );
  }
  const record = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, record);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds || ds.session.status === 'closed') {
    return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  }
  const parsed = parseLinkRefResolveBody(body);
  if (!parsed.ok) return jsonRes(res, 400, { ok: false, error: 'invalid_link_ref_payload' });
  const origin = ds.managedTurnOrigin;
  if (!origin?.turnId || origin.linkRefMode !== 'enabled') {
    return jsonRes(res, 409, { ok: false, error: 'link_ref_turn_not_open' });
  }
  const runtime = getLinkRefRuntime();
  if (!runtime) return jsonRes(res, 503, { ok: false, error: 'link_ref_ledger_unavailable' });
  try {
    const payload = runtime.resolveForDaemon({
      appId: ds.larkAppId,
      sessionId: params.sessionId,
      turnId: origin.turnId,
      ...(origin.dispatchAttempt !== undefined
        ? { dispatchAttempt: origin.dispatchAttempt }
        : {}),
    }, 'enabled', parsed.payload, parsed.responseKind);
    return jsonRes(res, 200, { ok: true, payload });
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code: unknown }).code)
      : 'link_ref_ledger_unavailable';
    const stable = code.startsWith('link_ref_') || code === 'expected_link_invalid_after_link_ref'
      ? code
      : 'link_ref_ledger_unavailable';
    return jsonRes(res, 409, { ok: false, error: stable });
  }
});

/** Delivery row for a final answer an isolated CLI already sent: the CLI
 * cannot open the shared feedback store, so the daemon records it with
 * correlation fields taken from the live session (see relayed-turn-delivery). */
ipcRoute('POST', `/api/sessions/:sessionId/${RELAYED_TURN_DELIVERY_ROUTE}`, async (req, res, params) => {
  let body: Record<string, unknown> | undefined;
  try {
    body = await readJsonBody<Record<string, unknown>>(req, RELAYED_TURN_DELIVERY_MAX_BYTES);
  } catch (error) {
    if (error instanceof JsonBodyTooLargeError) return jsonRes(res, 413, { ok: false, error: 'body_too_large' });
    return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  try {
    const { getSkillFeedbackStore } = await import('../services/skill-feedback-store.js');
    let webhookDestinations: import('../services/feedback-outbox.js').FeedbackWebhookDestination[] | undefined;
    try { webhookDestinations = ds ? getBot(ds.larkAppId).config.feedbackWebhooks?.destinations : undefined; } catch { /* bot gone */ }
    const origin = ds?.managedTurnOrigin;
    const turnId = origin?.turnId;
    const { feedbackPolicyForRelayedDelivery } = await import('../services/feedback-relay-policy.js');
    const feedback = ds ? await feedbackPolicyForRelayedDelivery({
      dataDir: config.session.dataDir, appId: ds.larkAppId, chatId: ds.chatId, callerOpenId: origin?.callerOpenId,
    }) : undefined;
    if (ds && (findActiveBySessionId(params.sessionId) !== ds || ds.managedTurnOrigin !== origin || origin?.turnId !== turnId)) {
      return jsonRes(res, 409, { ok: false, error: 'turn_mismatch' });
    }
    const result = await recordRelayedTurnDelivery({
      ds,
      body,
      store: await getSkillFeedbackStore(config.session.dataDir),
      webhookDestinations,
      feedback,
      teamId: ds ? resolveFeedbackTeamId({ dataDir: config.session.dataDir, chatId: ds.chatId }) : undefined,
    });
    if (result.ok && ds && turnId && ds.managedTurnOrigin === origin) {
      const binding = turnResultBinding(ds, turnId, origin?.dispatchAttempt, ds.workerGeneration);
      observeTurnResultDelivery(binding, { status: 'unavailable', reason: 'explicit_reply' }, {
        channel: 'im', platform: 'lark', status: typeof body.attachmentsExpected === 'number' && body.attachmentsExpected > 0 ? 'partial' : 'delivered',
        messages: [{ messageId: body.messageId as string, kind: 'primary' }],
      });
    }
    return result.ok
      ? jsonRes(res, 200, result)
      : jsonRes(res, result.status, { ok: false, error: result.error });
  } catch (error) {
    return jsonRes(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

let relayedTurnReplyInFlight = 0;
const relayedTurnReplySessionInFlight = new Map<string, number>();
const relayedTurnReplyQuota = createTurnReplyQuotaTracker();

interface RelayedTurnReplyCacheEntry {
  state: 'pending' | 'done' | 'failed';
  expiresAt: number;
  raw?: string;
}
const RELAYED_TURN_REPLY_RESULT_CACHE_TTL_MS = 10 * 60_000;
const RELAYED_TURN_REPLY_FAILURE_TTL_MS = 30_000;
const RELAYED_TURN_REPLY_RESULT_CACHE_MAX_KEYS = 1024;
const relayedTurnReplyResultCache = new Map<string, RelayedTurnReplyCacheEntry>();

function pruneRelayedTurnReplyResultCache(now = Date.now()): void {
  for (const [key, entry] of relayedTurnReplyResultCache) {
    if (entry.expiresAt <= now) relayedTurnReplyResultCache.delete(key);
  }
  while (relayedTurnReplyResultCache.size > RELAYED_TURN_REPLY_RESULT_CACHE_MAX_KEYS) {
    const oldest = relayedTurnReplyResultCache.keys().next().value;
    if (oldest === undefined) break;
    relayedTurnReplyResultCache.delete(oldest);
  }
}

/** Host-side structured turn-reply writer for an isolated CLI that cannot open
 *  the shared `<DATA_DIR>/session-turns/turns.sqlite` store directly.
 *  Authenticates and applies pre-body rate & per-session/global in-flight
 *  bounds BEFORE buffering any body bytes, then synchronously re-verifies the
 *  live origin after reading the bounded JSON body (zero TOCTOU). */
ipcRoute('POST', `/api/sessions/:sessionId/${RELAYED_TURN_REPLY_ROUTE}`, async (req, res, params) => {
  if (req.aborted || req.destroyed || res.destroyed) return;
  const trustedHost = isTrustedHostIpcRequest(req);
  const headerClaim = parseRelayedTurnReplyAuthHeaders(req.headers);
  const ds = findActiveBySessionId(params.sessionId);
  const candidateKey: RelayedTurnReplyKey | undefined = headerClaim.keyKind === 'capability'
    && ds?.managedTurnOrigin?.capability
    ? { kind: 'capability', material: ds.managedTurnOrigin.capability }
    : headerClaim.keyKind === 'host' && trustedHost && trustedHostRequestSecrets.get(req)
      ? { kind: 'host', material: trustedHostRequestSecrets.get(req)! }
      : undefined;
  const authenticated = candidateKey && verifyRelayedTurnReplyRequestProof({
    key: candidateKey,
    sessionId: params.sessionId,
    auth: headerClaim,
  });
  const signer = authenticated && headerClaim.turnId && headerClaim.requestNonce
    ? { key: candidateKey!, auth: headerClaim as RelayedTurnReplyRequestAuth }
    : undefined;
  const replyRaw = (status: number, raw: string): void => {
    if (signer) {
      res.setHeader(
        RELAYED_TURN_REPLY_HEADERS.responseProof,
        signRelayedTurnReplyResponse({
          key: signer.key,
          sessionId: params.sessionId,
          turnId: signer.auth.turnId,
          dispatchAttempt: signer.auth.dispatchAttempt,
          requestNonce: signer.auth.requestNonce,
          status,
          raw,
        }),
      );
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(raw);
  };
  const reply = (status: number, body: Record<string, unknown>): void => {
    replyRaw(status, JSON.stringify(body));
  };
  if (!authenticated || !signer) {
    closeUntrustedRequestAfterResponse(req, res);
    return reply(403, { ok: false, error: 'origin_unproven' });
  }
  if (!ds || ds.session.status === 'closed') {
    if (trustedHost) {
      drainRequest(req);
      return reply(404, { ok: false, error: 'session_not_active' });
    }
    closeUntrustedRequestAfterResponse(req, res);
    return reply(403, { ok: false, error: 'origin_unproven' });
  }
  const initialTurnId = ds.managedTurnOrigin?.turnId;
  if (!initialTurnId) {
    if (trustedHost) drainRequest(req);
    else closeUntrustedRequestAfterResponse(req, res);
    return reply(409, { ok: false, error: 'turn_unbound' });
  }
  if (signer.auth.turnId !== initialTurnId) {
    if (trustedHost) drainRequest(req);
    else closeUntrustedRequestAfterResponse(req, res);
    return reply(409, { ok: false, error: 'turn_mismatch' });
  }

  // Exact replay gets the already-authenticated result without reading the body
  // or consuming another pre-body request slot. The cached 200 acknowledges the
  // ORIGINAL authenticated payload hash; changed bytes have no committed effect.
  // Pending duplicates coalesce to a retryable 503 instead of becoming another
  // slow body / in-flight occupant.
  pruneRelayedTurnReplyResultCache();
  const resultCacheKey = JSON.stringify([
    params.sessionId,
    signer.key.kind,
    signer.auth.turnId,
    signer.auth.requestNonce,
    signer.auth.payloadSha256,
  ]);
  const cached = relayedTurnReplyResultCache.get(resultCacheKey);
  if (cached?.state === 'done' && cached.raw !== undefined) {
    relayedTurnReplyResultCache.delete(resultCacheKey);
    relayedTurnReplyResultCache.set(resultCacheKey, cached);
    if (trustedHost) drainRequest(req);
    else closeUntrustedRequestAfterResponse(req, res);
    return replyRaw(200, cached.raw);
  }
  if (cached) {
    if (trustedHost) drainRequest(req);
    else closeUntrustedRequestAfterResponse(req, res);
    return reply(503, {
      ok: false,
      error: cached.state === 'pending' ? 'turn_reply_in_progress' : 'turn_reply_retry_required',
    });
  }
  const preQuota = relayedTurnReplyQuota.admitPreBodyRequest(params.sessionId, initialTurnId);
  if (!preQuota.ok) {
    if (trustedHost) drainRequest(req);
    else closeUntrustedRequestAfterResponse(req, res);
    return reply(429, { ok: false, error: preQuota.error });
  }
  const sessionInFlight = relayedTurnReplySessionInFlight.get(params.sessionId) ?? 0;
  if (!trustedHost && (
    relayedTurnReplyInFlight >= RELAYED_TURN_REPLY_MAX_IN_FLIGHT
    || sessionInFlight >= RELAYED_TURN_REPLY_MAX_IN_FLIGHT_PER_SESSION
  )) {
    closeUntrustedRequestAfterResponse(req, res);
    return reply(429, { ok: false, error: 'too_many_turn_reply_requests' });
  }

  if (!trustedHost) {
    relayedTurnReplyInFlight += 1;
    relayedTurnReplySessionInFlight.set(params.sessionId, sessionInFlight + 1);
  }
  const pendingCacheEntry: RelayedTurnReplyCacheEntry = {
    state: 'pending',
    expiresAt: Date.now() + RELAYED_TURN_REPLY_RESULT_CACHE_TTL_MS,
  };
  relayedTurnReplyResultCache.set(resultCacheKey, pendingCacheEntry);
  pruneRelayedTurnReplyResultCache();
  let body: unknown;
  try {
    body = await readBoundedJsonBody<unknown>(
      req,
      RELAYED_TURN_REPLY_MAX_BYTES,
      RELAYED_TURN_REPLY_BODY_TIMEOUT_MS,
    );
  } catch (error) {
    if (req.aborted || req.destroyed || res.destroyed) return;
    if (error instanceof IpcBodyTooLargeError) {
      closeUntrustedRequestAfterResponse(req, res);
      return reply(413, { ok: false, error: 'body_too_large' });
    }
    if (error instanceof IpcBodyTimeoutError) {
      closeUntrustedRequestAfterResponse(req, res);
      return reply(408, { ok: false, error: 'body_timeout' });
    }
    return reply(400, { ok: false, error: 'bad_json' });
  } finally {
    if (relayedTurnReplyResultCache.get(resultCacheKey) === pendingCacheEntry) {
      // A failed/aborted request leaves a short retry tombstone, not a terminal
      // 400 cache: exact replays stop consuming pre-body quota, while the real
      // client can immediately reseal the same replies under a fresh nonce.
      relayedTurnReplyResultCache.set(resultCacheKey, {
        state: 'failed',
        expiresAt: Date.now() + RELAYED_TURN_REPLY_FAILURE_TTL_MS,
      });
    }
    if (!trustedHost) {
      relayedTurnReplyInFlight = Math.max(0, relayedTurnReplyInFlight - 1);
      const remaining = (relayedTurnReplySessionInFlight.get(params.sessionId) ?? 1) - 1;
      if (remaining > 0) relayedTurnReplySessionInFlight.set(params.sessionId, remaining);
      else relayedTurnReplySessionInFlight.delete(params.sessionId);
    }
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return reply(400, { ok: false, error: 'bad_json' });
  }

  // Zero-TOCTOU post-read re-verification: synchronous from here to SQLite commit.
  const currentDs = findActiveBySessionId(params.sessionId);
  if (!currentDs || currentDs !== ds || currentDs.session.status === 'closed') {
    return reply(
      trustedHost ? 404 : 403,
      { ok: false, error: trustedHost ? 'session_not_active' : 'origin_unproven' },
    );
  }
  const currentOrigin = currentDs.managedTurnOrigin;
  if (!currentOrigin?.turnId) {
    return reply(
      trustedHost ? 409 : 403,
      { ok: false, error: trustedHost ? 'turn_mismatch' : 'origin_unproven' },
    );
  }
  if (currentOrigin.turnId !== initialTurnId) {
    return reply(409, { ok: false, error: 'turn_mismatch' });
  }
  if (signer.key.kind === 'capability') {
    const postAuth = verifyRelayedTurnReplyRequestProof({
      key: { kind: 'capability', material: currentOrigin.capability },
      sessionId: params.sessionId,
      auth: headerClaim,
    });
    if (!postAuth) {
      return reply(403, { ok: false, error: 'origin_unproven' });
    }
  }

  const plaintext = openRelayedTurnReplyRequest({
    key: signer.key,
    sessionId: params.sessionId,
    auth: signer.auth,
    body,
  });
  if (!plaintext) {
    return reply(400, { ok: false, error: 'invalid_turn_reply' });
  }
  const result = recordRelayedTurnReply({
    ds: currentDs,
    body: plaintext as unknown as Record<string, unknown>,
    dataDir: config.session.dataDir,
    quota: relayedTurnReplyQuota,
    quotaSlot: preQuota.slot,
  });
  if (result.ok) {
    const raw = JSON.stringify(result);
    relayedTurnReplyResultCache.set(resultCacheKey, {
      state: 'done',
      expiresAt: Date.now() + RELAYED_TURN_REPLY_RESULT_CACHE_TTL_MS,
      raw,
    });
    pruneRelayedTurnReplyResultCache();
    return replyRaw(200, raw);
  }
  return reply(result.status, { ok: false, error: result.error });
});

/** Feedback send lease for an isolated CLI that cannot take it in-process
 * (see acquireFeedbackSendLeaseFor); bound to the authenticated session. */
ipcRoute('POST', `/api/sessions/:sessionId/${FEEDBACK_SEND_LEASE_ROUTE}`, async (req, res, params) => {
  let body: Record<string, unknown> | undefined;
  try { body = await readJsonBody<Record<string, unknown>>(req, 4096); }
  catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  // Release uses the lease-scoped credential returned at acquisition, not the
  // origin turn's current capability. The handler verifies its persisted hash
  // together with the exact lease/pid/session, so rotation, session close and
  // daemon restart cannot strand an already-delivered send.
  if (body.action === 'release') {
    const result = handleFeedbackSendLeaseRelay(config.session.dataDir, params.sessionId, body);
    return jsonRes(res, result.status, result.body);
  }
  const ds = findActiveBySessionId(params.sessionId);
  // Managed meeting sends originate in a receiver session too. This route only
  // guards feedback maintenance; it does not perform a managed session action.
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body, { allowReceiver: true });
  if (!auth.ok || !ds) return jsonRes(res, 403, { ok: false, error: auth.ok ? 'session_not_active' : auth.error });
  // A CLI in a PID namespace (Linux bwrap --unshare-pid) reports its
  // namespace-local pid; the lease must name the host process. Linux always
  // has procfs, so an unprovable mapping is refused rather than leasing
  // whichever host process happens to share the number. Elsewhere (macOS)
  // there is no PID namespace and the reported pid is the host pid.
  const hostPid = typeof body.processId === 'number' ? resolveNamespaceLocalPid(body.processId, previewOwnerPids(ds)) : null;
  if (hostPid === null && typeof body.processId === 'number' && process.platform === 'linux') {
    return jsonRes(res, 409, { ok: false, error: 'feedback_process_identity_unavailable' });
  }
  const result = handleFeedbackSendLeaseRelay(config.session.dataDir, ds.session.sessionId,
    hostPid ? { ...body, processId: hostPid } : body);
  return jsonRes(res, result.status, result.body);
});

ipcRoute('POST', '/api/sessions/:sessionId/feedback-bind', async (req, res, params) => {
  const ds = findActiveBySessionId(params.sessionId);
  let body: Record<string, unknown>;
  const { FEEDBACK_BIND_MAX_BYTES, normalizeFeedbackContext } = await import('../services/feedback-context.js');
  try { body = await readJsonBody<Record<string, unknown>>(req, FEEDBACK_BIND_MAX_BYTES); }
  catch { return jsonRes(res, 400, { error: 'bad_json' }); }
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok || !ds) return jsonRes(res, 403, { error: 'feedback_binding_forbidden' });
  const execution = {
    turnId: ds.managedTurnOrigin?.turnId,
    capability: ds.managedTurnOrigin?.capability,
    dispatchAttempt: ds.managedTurnOrigin?.dispatchAttempt,
    appId: ds.larkAppId,
    sessionId: ds.session.sessionId,
    chatId: ds.chatId,
    rootMessageId: ds.session.rootMessageId,
  };
  const turnId = execution.turnId;
  if (body.expectedTurnId !== turnId) return jsonRes(res, 409, { error: 'feedback_binding_turn_mismatch' });
  if (!turnId || typeof body.sourceMessageId !== 'string' || !/^om_[A-Za-z0-9_-]+$/.test(body.sourceMessageId)
    || !['substantive', 'clarification', 'progress', 'failed'].includes(String(body.answerKind))) {
    return jsonRes(res, 400, { error: 'feedback_binding_invalid' });
  }
  let context;
  try { context = normalizeFeedbackContext(body.context); }
  catch (error) { return jsonRes(res, 400, { error: error instanceof Error ? error.message : 'feedback_context_invalid' }); }
  const detail = await getMessageDetail(ds.larkAppId, body.sourceMessageId, { userCardContent: false });
  const message = detail?.items?.[0] ?? detail;
  if (message?.chat_id !== ds.chatId) return jsonRes(res, 403, { error: 'feedback_binding_wrong_chat' });
  if (ds.session.rootMessageId && ds.session.rootMessageId !== ds.chatId && body.sourceMessageId !== ds.session.rootMessageId) {
    const sourceThread = await getMessageThreadId(ds.larkAppId, body.sourceMessageId);
    const rootThread = await getMessageThreadId(ds.larkAppId, ds.session.rootMessageId);
    if (!sourceThread || sourceThread !== rootThread) return jsonRes(res, 403, { error: 'feedback_binding_wrong_topic' });
  }
  const { FeedbackExtensionStore } = await import('../services/feedback-extension-store.js');
  const store = await FeedbackExtensionStore.open(config.session.dataDir);
  try {
    if (findActiveBySessionId(params.sessionId) !== ds
      || !sessionCliIpcAuth(req, ds, params.sessionId, body).ok
      || ds.managedTurnOrigin?.turnId !== turnId
      || ds.managedTurnOrigin?.capability !== execution.capability
      || ds.managedTurnOrigin?.dispatchAttempt !== execution.dispatchAttempt
      || ds.larkAppId !== execution.appId || ds.session.sessionId !== execution.sessionId
      || ds.chatId !== execution.chatId || ds.session.rootMessageId !== execution.rootMessageId
      || ds.session.status === 'closed') {
      return jsonRes(res, 409, { error: 'feedback_binding_turn_mismatch' });
    }
    try {
      store.bindSubject(ds.larkAppId, ds.session.sessionId, turnId, {
        sourceMessageId: body.sourceMessageId, answerKind: body.answerKind as 'substantive' | 'clarification' | 'progress' | 'failed',
        ...(context === undefined ? {} : { context }),
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'feedback_subject_binding_conflict') {
        return jsonRes(res, 409, { error: error.message });
      }
      throw error;
    }
    return jsonRes(res, 200, {
      ok: true, turnId, sourceMessageId: body.sourceMessageId, contextBound: context !== undefined,
    });
  } finally { store.close(); }
});

const deferredTopicClaims = new DeferredTopicClaimRegistry({
  readBinding: sessionId => readDeferredTopicBinding(config.session.dataDir, sessionId),
  writeBinding: binding => writeDeferredTopicBinding(config.session.dataDir, binding),
  lookupRoot: async (larkAppId, rootMessageId) => deferredTopicRootFactsFromDetail(
    await getMessageDetail(larkAppId, rootMessageId, { userCardContent: false, timeoutMs: 10_000 }),
  ),
});

/** First-message claim of a silent fresh-topic schedule run for an isolated
 * CLI that cannot write the host binding sidecar (see deferred-topic-claim). */
ipcRoute('POST', `/api/sessions/:sessionId/${DEFERRED_TOPIC_CLAIM_ROUTE}`, async (req, res, params) => {
  let body: Record<string, unknown> | undefined;
  try {
    body = await readJsonBody<Record<string, unknown>>(req, DEFERRED_TOPIC_CLAIM_MAX_BYTES);
  } catch (error) {
    if (error instanceof JsonBodyTooLargeError) return jsonRes(res, 413, { ok: false, error: 'body_too_large' });
    return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  const request = parseDeferredTopicClaimRequest(body);
  if (!request) return jsonRes(res, 400, { ok: false, error: 'invalid_deferred_topic_request' });
  try {
    const result = await deferredTopicClaims.handle(ds, request);
    return result.ok
      ? jsonRes(res, 200, result)
      : jsonRes(res, result.status, result);
  } catch (error) {
    return jsonRes(res, 409, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

/** Canonical daemon-side close used by the dashboard and `botmux delete`.
 *  Host callers authenticate with HMAC; a read-isolated CLI may close only its
 *  exact live session with the rotating per-turn capability. */
ipcRoute('POST', '/api/sessions/:sessionId/close', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req)
    .catch(() => ({} as Record<string, unknown>));
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  const scheduledIdleCleanup = isTrustedHostIpcRequest(req)
    && body.idleCleanup === true && body.idleCleanupSource === 'scheduled';
  if (body.executionCapacityRecovery !== undefined) {
    if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, {ok:false, error:'host_control_required'});
    const recovery = body.executionCapacityRecovery as {token?: unknown} | null;
    if (!recovery || typeof recovery !== 'object' || typeof recovery.token !== 'string' || !recovery.token.trim()) {
      return jsonRes(res, 400, {ok:false, error:'capacity_token_required'});
    }
    if (coordinationModeIsPrimary()) return jsonRes(res, 409, {ok:false, error:'capacity_recovery_primary_unsupported'});
    const token = recovery.token;
    const appId = ds?.larkAppId ?? sessionStore.getOwnedSession(params.sessionId)?.larkAppId ?? cachedLarkAppId;
    const stop = () => closeSession(params.sessionId, {executionCapacityRecovery:{token}, userClosed:true});
    const result = appId ? await withBotTurnMutation(appId, stop) : await stop();
    return jsonRes(res, result.ok ? 200 : 409, result);
  }
  if (coordinationModeIsPrimary()) {
    // 副本本地 close 可能已经返回成功，但 PostgreSQL primary 行仍是 active。
    // 只有通过鉴权的宿主/Dashboard 请求可以进入持久 lifecycle lane；
    // 会话内 capability 不能据此获得 trusted-host 权限。
    if (!isTrustedHostIpcRequest(req)) {
      return jsonRes(res, 409, { ok: false, error: 'durable_primary_requires_host_control' });
    }
    // The durable control can outlive this request and run on another replica.
    // It cannot carry or recheck the idle condition at its close boundary.
    if (scheduledIdleCleanup) {
      return jsonRes(res, 409, { ok: false, error: 'durable_primary_idle_cleanup_unsupported' });
    }
    if (!durableSessionLifecycleHandler) {
      return jsonRes(res, 503, { ok: false, error: 'durable_primary_unavailable' });
    }
    try {
      const result = await durableSessionLifecycleHandler({
        sessionId: params.sessionId,
        action: 'close',
        ...(typeof body.rootId === 'string' ? { rootId: body.rootId } : {}),
      });
      return jsonRes(res, result.ok ? 200 : 409, result);
    } catch (error) {
      return jsonRes(res, 503, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const initial = findSessionRecord(params.sessionId);
  const initiallyClosed = initial?.status === 'closed';
  let codexArchiveReleaseTicket: CodexCleanupReleaseTicket | undefined;
  let archiveCodex = false;
  const closeCurrentGeneration = () => {
    const current = findSessionRecord(params.sessionId);
    archiveCodex = codexCleanupArchiveEnabled(findActiveBySessionId(params.sessionId)?.larkAppId ?? current?.larkAppId);
    return closeSession(params.sessionId, {
      archiveCodex,
      ...(scheduledIdleCleanup ? { backgroundExecutionCleanup: true } : {}),
      // Dashboard "close" and `botmux delete` are human closes (empty body); only
      // idle/auto cleanup (idleCleanup: true) stays resumable.
      ...(body.idleCleanup === true ? {} : { userClosed: true }),
      ...(isTrustedHostIpcRequest(req) && body.cardVisibility === 'private' ? { cardVisibility: 'private' as const } : {}),
      onCodexCleanupRelease: ticket => { codexArchiveReleaseTicket = ticket; },
    });
  };
  const cleanupSource = body.idleCleanupSource === 'manual' ? 'manual'
    : body.idleCleanupSource === 'scheduled' ? 'scheduled' : 'unspecified';
  logger.info(`[session-close] session=${params.sessionId} intent=${body.idleCleanup === true ? `idle_cleanup:${cleanupSource}` : 'explicit_close'}`);
  const cleanupArchive = async (): Promise<string | undefined> => {
    const row = sessionStore.getOwnedSession(params.sessionId);
    if (!row) return;
    const enabled = archiveCodex;
    const error = await archiveCodexForCleanup(row, enabled, sessionStore.updateSession, undefined,
      async () => codexArchiveReleaseTicket?.released);
    const outcome = error === 'codex_archive_target_unverified' || error === 'codex_archive_target_invalid'
      ? error : error ? 'rpc_failed' : !enabled ? 'disabled'
        : row.codexCleanupArchive?.state === 'archived' ? 'archived' : 'not_applicable';
    logger.info(`[idle-cleanup] session=${row.sessionId} source=${body.idleCleanup === true ? cleanupSource : 'explicit_close'} codexArchive=${outcome}`);
    return error;
  };
  // Resolve the owning bot for the FIFO-drain gate from the live DaemonSession
  // first (it carries larkAppId even before a persisted record exists), then the
  // stored row, then this daemon's own identity. A trusted-host close of an
  // already-missing session has no owner to key the gate on, so close directly:
  // closeSession is idempotent and reports alreadyClosed.
  const larkAppId = ds?.larkAppId || initial?.larkAppId || cachedLarkAppId;
  if (!larkAppId) {
    if (scheduledIdleCleanup) return jsonRes(res, 409, { ok: false, error: 'idle_cleanup_candidate_changed' });
    const r = await closeCurrentGeneration();
    const archiveError = r.ok && (!initiallyClosed || initial?.codexCleanupArchive) ? await cleanupArchive() : undefined;
    return jsonRes(res, r.ok ? 200 : 502, { ...r, ...(archiveError ? { archiveError } : {}) });
  }
  const closeAfterDrain = async () => {
    // Re-resolve only after every earlier admitted turn has drained. Explicit
    // close is the abandon boundary and may clear accepted FIFO, but it must
    // never clear a stale pre-drain snapshot while a turn is still preparing.
    const current = findSessionRecord(params.sessionId);
    if (current && current.status === 'closed') {
      archiveCodex = codexCleanupArchiveEnabled(findActiveBySessionId(params.sessionId)?.larkAppId ?? current.larkAppId);
      // Manual re-close must revoke jobs preserved by automatic cleanup. Do
      // not return before the canonical durable close clears that marker.
      if (current.backgroundExecutionCleanupClosedAt
        && !scheduledIdleCleanup) {
        await closeCurrentGeneration();
      }
      // A human re-close of a row that idle cleanup already closed is still the
      // human's intent to end the conversation: stamp it so the topic does not
      // auto-resume (closeSession's stamp only fires on an open -> closed edge).
      if (body.idleCleanup !== true) {
        const row = sessionStore.getOwnedSession(params.sessionId);
        if (row && row.status === 'closed' && !row.userClosedAt) {
          row.userClosedAt = new Date().toISOString();
          sessionStore.updateSession(row);
        }
      }
      // A closed row can still carry an UNCANCELLED remote session (a quarantined
      // lineage is parked, not cancelled). Short-circuiting to a bare success here
      // meant a retry — or any client that lost the first response — could never
      // learn about it, so replay the same outcome the close itself would report.
      const residual = mojoCloseResidualForRow(current);
      const archiveError = current.codexCleanupArchive ? await cleanupArchive() : undefined;
      if (archiveError) return jsonRes(res, 200, { ok: true, alreadyClosed: true, archiveError, ...(residual ? { residual } : {}) });
      return jsonRes(res, 200, residual
        ? { ok: true, outcome: 'closed_with_residual', residual, alreadyClosed: true }
        : { ok: true, outcome: 'closed', alreadyClosed: true });
    }
    if (scheduledIdleCleanup) {
      // Dashboard selected the candidate asynchronously. Check the owning
      // daemon's current state after earlier messages have been admitted.
      const live = findActiveBySessionId(params.sessionId);
      const owned = live?.session ?? sessionStore.getOwnedSession(params.sessionId);
      const cleanup = readGlobalConfig({ fresh: true }).sessionCleanup;
      if (cleanup?.enabled !== true || owned?.status !== 'active'
        || (live?.larkAppId ?? owned.larkAppId ?? cachedLarkAppId) !== larkAppId
        || hasProtectedSessionMutationOwnership(live ?? owned)
        || (live && (live.activeInteractiveTurn || hasUnacceptedCliInput(live)
          || isSessionTransferring(live) || isSessionLifecycleInFlight(live)))) {
        return jsonRes(res, 409, { ok: false, error: 'idle_cleanup_candidate_changed' });
      }
      const row = live
        ? composeRowFromActive(live, bulkDashboardRowOptions)
        : composeRowFromPersistedActive(owned, bulkDashboardRowOptions);
      if (live) row.lastMessageAt = Math.max(row.lastMessageAt, live.lastMessageAt || 0);
      const hours = resolveCleanupHours(cleanup);
      const now = Date.now();
      if (!isIdleCleanupCandidate(row, hours, now) && !isDormantCleanupCandidate(row, hours, now)) {
        return jsonRes(res, 409, { ok: false, error: 'idle_cleanup_candidate_changed' });
      }
    }
    const r = await closeCurrentGeneration();
    const archiveError = r.ok ? await cleanupArchive() : undefined;
    jsonRes(res, r.ok ? 200 : 502, { ...r, ...(archiveError ? { archiveError } : {}) });
  };
  if (!scheduledIdleCleanup) return withBotTurnMutation(larkAppId, closeAfterDrain);
  // A long-running admission must not block new turns while a background sweep waits.
  const mutation = await tryWithBotTurnMutation(larkAppId, 1_000, () => {
    if (!req.aborted && !res.destroyed) return closeAfterDrain();
  });
  if (!mutation.acquired && !res.destroyed) {
    return jsonRes(res, 409, { ok: false, error: 'idle_cleanup_admission_busy' });
  }
});

// Intentionally not proxied through the public Dashboard or the core-only
// unauthenticated async-trigger allowlist.
const MODEL_REMOVAL_ROUTE = '/api/sessions/:sessionId/model-removal-interrupt';
function liveModelRemovalTarget(ds: DaemonSession): ModelRemovalTarget | undefined {
  const { session, activeInteractiveTurn } = ds;
  const caller = activeInteractiveTurn?.caller;
  if (session.creationSource !== 'ordinary-feishu' || session.status === 'closed'
      || !larkTransportEnabled(ds) || !caller || caller.senderType !== 'user' || caller.source
      || ds.adoptedFrom || ds.initConfig?.adoptMode || ds.initConfig?.existingAppServerEndpoint
      || ds.initConfig?.codexRpcInput || ds.initConfig?.workflowNodeSession
      || isRemoteBackendSession(ds) || isSessionTransferring(ds) || isSessionRestartInFlight(ds)
      || session.codexModelSelection?.override || session.groupDefaultModels?.codex
      || ds.spawnModelOverride
      || (ds.initConfig?.cliId ?? session.cliId) !== 'codex'
      || !ds.worker || ds.worker.killed || ds.statuslineActiveModelStale || ds.activeModelFromSeed
      || !ds.activeModel || !ds.statuslineLaunchGen) return;
  return { turnId: activeInteractiveTurn!.turnId, model: ds.activeModel, launchGeneration: ds.statuslineLaunchGen };
}

ipcRoute('GET', MODEL_REMOVAL_ROUTE, (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds || ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  return jsonRes(res, 200, { ok: true, target: liveModelRemovalTarget(ds) ?? null });
});

ipcRoute('POST', MODEL_REMOVAL_ROUTE, async (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds || ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  let body: { turnId: string; model: string; launchGeneration: string; catalog?: unknown };
  try { body = await readJsonBody(req, 128 * 1024); }
  catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  if (!body || typeof body !== 'object') return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  return withBotTurnMutation(ds.larkAppId, async () => {
    if (req.aborted || res.destroyed) return;
    const now = Date.now();
    const catalog = modelRemovalObservation(body.catalog, now);
    if (!catalog) return jsonRes(res, 400, { ok: false, error: 'invalid_catalog' });
    const target = findActiveBySessionId(params.sessionId) === ds ? liveModelRemovalTarget(ds) : undefined;
    if (!shouldInterruptRemovedModel(body, target, catalog, now)) {
      return jsonRes(res, 409, { ok: false, error: 'model_removal_target_changed_or_available' });
    }
    const result = await interruptExactWorkerTurn(ds, body.turnId, 10_000, {
      model: body.model, launchGeneration: body.launchGeneration, observation: catalog,
    });
    // Delivery is not proof that the CLI has exited or reached a native terminal.
    return jsonRes(res, result.ok ? 202 : result.reason === 'stale_turn' ? 409 : 503,
      result.ok ? { ok: true, state: 'interrupt_delivered' } : { ok: false, error: result.reason });
  });
});

/** Stop exactly one active async trigger without closing its session. The
 * worker confirms turn identity before Ctrl+C is injected; this endpoint never
 * falls back to a broad session interrupt. */
ipcRoute('POST', '/api/sessions/:sessionId/turns/:triggerId/interrupt', async (_req, res, params) => {
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds || ds.session.status === 'closed') {
    return jsonRes(res, 404, { ok: false, errorCode: 'session_not_found', error: 'active session not found' });
  }
  if (isSessionTransferring(ds)) {
    return jsonRes(res, 409, { ok: false, errorCode: 'trigger_failed', error: 'session transfer in progress' });
  }
  const larkAppId = ds.larkAppId;
  return withBotTurnMutation(larkAppId, async () => {
    // Recheck under the mutation fence: an accepted new turn must not be
    // interrupted by a request that was admitted against an older snapshot.
    if (findActiveBySessionId(params.sessionId) !== ds || ds.session.status === 'closed') {
      return jsonRes(res, 404, { ok: false, errorCode: 'session_not_found', error: 'active session not found' });
    }
    const result = ds.asyncTriggerResults?.get(params.triggerId);
    const durable = asyncTriggerStore.lookup(params.sessionId, params.triggerId);
    if (!result && !durable) {
      return jsonRes(res, 404, { ok: false, errorCode: 'bad_request', error: 'async trigger not found for this session' });
    }
    if (result?.status === 'interrupted' || durable?.result.status === 'interrupted') {
      return jsonRes(res, 200, { ok: true, action: 'interrupted', sessionId: params.sessionId, triggerId: params.triggerId, idempotent: true });
    }
    if (result?.status === 'completed' || result?.status === 'failed'
      || durable?.result.status === 'completed' || durable?.result.status === 'failed') {
      return jsonRes(res, 409, { ok: false, errorCode: 'trigger_failed', error: 'async trigger is already terminal' });
    }
    // A durable pending row without a live in-memory turn cannot prove which
    // CLI turn would be hit, so fail closed rather than sending a broad Ctrl+C.
    if (!result || result.status !== 'pending') {
      return jsonRes(res, 409, { ok: false, errorCode: 'trigger_failed', error: 'async trigger is not live in this daemon generation' });
    }
    const delivery = await interruptExactWorkerTurn(ds, params.triggerId);
    if (!delivery.ok) {
      const status = delivery.reason === 'stale_turn' ? 409 : 503;
      return jsonRes(res, status, { ok: false, errorCode: 'trigger_failed', error: `interrupt not delivered: ${delivery.reason}` });
    }
    const interruptedAt = Date.now();
    result.status = 'interrupted';
    result.interruptedAt = interruptedAt;
    try {
      const outcome = asyncTriggerStore.recordInterruptedStrict(params.sessionId, params.triggerId, interruptedAt, larkAppId);
      if (outcome === 'already_completed') {
        ds.asyncTriggerResults?.delete(params.triggerId);
        return jsonRes(res, 409, { ok: false, errorCode: 'trigger_failed', error: 'async trigger completed before interrupt was recorded' });
      }
    } catch (err) {
      // Do not claim a durable terminal without its required restart proof.
      // The process was interrupted, but callers must retry/poll after storage
      // recovery rather than receiving an unsafe success acknowledgement.
      result.status = 'pending';
      result.interruptedAt = undefined;
      return jsonRes(res, 503, { ok: false, errorCode: 'trigger_failed', error: `interrupt persistence failed: ${ipcErrorText(err)}` });
    }
    // Only release worker-exit convergence after the durable interrupt proof
    // exists. Otherwise an exit between Ctrl+C and fsync could rewrite this
    // caller-selected terminal into dispatch_unknown.
    ds.idempotentAsyncTurns?.delete(params.triggerId);
    return jsonRes(res, 200, { ok: true, action: 'interrupted', sessionId: params.sessionId, triggerId: params.triggerId,
      ...(delivery.operationId ? { cancellation: { operationId: delivery.operationId, state: 'requested', nativeConfirmed: false } } : {}) });
  });
});

const pendingNativeWakeSubmits = new WeakSet<NonNullable<DaemonSession['worker']>>();
type NativeWakeSubmitDisposition = Extract<WorkerToDaemon, { type: 'prompt_submitted_processed' }>['disposition'];

/** Wait for the exact worker to finish the usual submit path (or own the wake)
 * before telling the synchronous native hook it can continue. */
function forwardNativeWakeSubmit(
  worker: NonNullable<DaemonSession['worker']>,
  message: Extract<DaemonToWorker, { type: 'prompt_submitted' }> & { nativeWake: { requestId: string } },
): Promise<NativeWakeSubmitDisposition | undefined> {
  if (pendingNativeWakeSubmits.has(worker)) return Promise.resolve(undefined);
  pendingNativeWakeSubmits.add(worker);
  return new Promise(resolve => {
    let done = false;
    const finish = (disposition?: NativeWakeSubmitDisposition): void => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      worker.off('message', onMessage);
      worker.off('disconnect', onExit);
      worker.off('exit', onExit);
      pendingNativeWakeSubmits.delete(worker);
      resolve(disposition);
    };
    const onMessage = (value: unknown): void => {
      const ack = value as { type?: unknown; requestId?: unknown; disposition?: unknown } | null;
      if (ack?.type === 'prompt_submitted_processed' && ack.requestId === message.nativeWake.requestId
        && (ack.disposition === 'retained' || ack.disposition === 'revoked'
          || ack.disposition === 'ordinary' || ack.disposition === 'stale')) {
        finish(ack.disposition);
      }
    };
    const onExit = (): void => finish();
    const timeout = setTimeout(onExit, 700);
    timeout.unref?.();
    worker.on('message', onMessage);
    worker.once('disconnect', onExit);
    worker.once('exit', onExit);
    try {
      worker.send(message, error => { if (error) onExit(); });
    } catch { onExit(); }
  });
}

function nativeWakeTaskIds(input: unknown): string[] | undefined {
  if (!Array.isArray(input) || input.length === 0 || input.length > 16
    || !input.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))) return undefined;
  return [...new Set<string>(input)];
}

/** Normal live revocation retains only the session-lifetime policy lookup and
 * rotates the anonymous live token. That exact callerless residue is not a
 * successor turn; any additional field fails closed. */
function isPolicyOnlyRevocationResidue(
  current: DaemonSession['managedTurnOrigin'],
  previous: DaemonSession['managedTurnOrigin'],
): boolean {
  return !!current && !!previous?.policyCapability
    && !!current.capability && current.capability !== previous.capability
    && current.policyCapability === previous.policyCapability
    && Object.keys(current).every(key => key === 'capability'
      || key === 'policyCapability' || key === 'originChannelId');
}

/** 解析 hook 上报的键候选：以已校验的 raw 主身份打头并去重，最多保留 4 个；
 *  畸形条目忽略。候选顺序即消歧优先级（raw 直接身份优先于传输壳解包候选）。 */
function parsePromptKeyCandidates(
  raw: unknown,
  primaryFingerprint: string,
  primaryPrefix?: string,
): PromptKeyCandidate[] {
  const out: PromptKeyCandidate[] = [];
  const seen = new Set<string>();
  const push = (fp: unknown, pf: unknown): void => {
    if (typeof fp !== 'string' || !/^[a-f0-9]{64}$/.test(fp) || seen.has(fp)) return;
    seen.add(fp);
    out.push({
      fingerprint: fp,
      ...(typeof pf === 'string' && pf.length > 0 ? { prefix: pf.slice(0, 64) } : {}),
    });
  };
  push(primaryFingerprint, primaryPrefix);
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, 4)) {
      if (item && typeof item === 'object') {
        const candidate = item as Record<string, unknown>;
        push(candidate.fingerprint, candidate.prefix);
      }
    }
  }
  return out;
}

/**
 * Host-side atomic claim/pop for the UserPromptSubmit hook（#794 方向 B）。
 *
 * 沙箱内的 `botmux user-prompt-hook` 不能在 read-only 的 `prompt-ctx/<sid>` 里
 * unlink（HIGH-2），同正文多轮也不能靠 FIFO 猜（HIGH-1）。hook 提交
 * (session 凭据 + fingerprint)，宿主在 managedTurnOrigin 与 worker 报告的
 * type-ahead 候选集里做全局唯一匹配，先删再返回。任何歧义都不消费：
 * 漏 claim 只孤儿化自己那条，不污染后续轮。
 *
 * 鉴权与 /close、/slash 同构：trusted-host HMAC，或本会话 rotating per-turn
 * capability（沙箱内读 host secret 失败时的回退）。普通上下文未命中保持
 * fail-open。原生唤醒必须等其 worker 处理，且从不领取 IM envelope。
 */
ipcRoute('POST', '/api/sessions/:sessionId/prompt-ctx/claim', async (req, res, params) => {
  const body = await readJsonBody<{
    fingerprint?: unknown;
    prefix?: unknown;
    keyCandidates?: unknown;
    nativeWakeTaskIds?: unknown;
  } & Record<string, unknown>>(req).catch(() => ({}) as {
    fingerprint?: unknown;
    prefix?: unknown;
    keyCandidates?: unknown;
    nativeWakeTaskIds?: unknown;
  } & Record<string, unknown>);
  const ds = findActiveBySessionId(params.sessionId);
  // claim 只读 daemon 自有本轮非凭证上下文（reminder/whiteboard），receiver 会话
  // 也允许（allowReceiver: true）；close/slash/cd 等 managed action 仍默认拒绝。
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body, { allowReceiver: true });
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  const fingerprint = typeof body?.fingerprint === 'string' ? body.fingerprint : '';
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_fingerprint' });
  }
  const prefix = typeof body?.prefix === 'string' && body.prefix.length > 0
    ? body.prefix.slice(0, 64)
    : undefined;
  // Hook 键候选（raw 主身份在前，至多一层 unwrapped 在后）。缺省/畸形时退化为
  // 仅主 fingerprint/prefix 的单候选，兼容旧客户端与直接调路由的测试。
  const keyCandidates = parsePromptKeyCandidates(body?.keyCandidates, fingerprint, prefix);
  const w = ds?.worker;
  // Presence of this field is native intent. Invalid native input must never
  // fall through to the ordinary claim/pop path and consume an IM envelope.
  const nativeWakeRequested = Object.prototype.hasOwnProperty.call(body, 'nativeWakeTaskIds');
  const wakeTasks = nativeWakeRequested ? nativeWakeTaskIds(body.nativeWakeTaskIds) : undefined;
  if (nativeWakeRequested && (!wakeTasks
    || !prefix?.startsWith('<task-notification>') || ds?.session.cliId !== 'claude-code')) {
    return jsonRes(res, 503, { ok: false, error: 'native_wake_invalid_request' });
  }
  if (wakeTasks) {
    if (!w || w.killed || w.connected === false || ds?.session.status !== 'active') {
      return jsonRes(res, 503, { ok: false, error: 'native_wake_worker_unavailable' });
    }
    const generation = ds.workerGeneration;
    const owner = ds.managedTurnOrigin;
    const disposition = await forwardNativeWakeSubmit(w, {
      type: 'prompt_submitted', fingerprint, ...(prefix ? { prefix } : {}),
      nativeWake: {
        requestId: randomBytes(16).toString('hex'), taskIds: wakeTasks,
        ...(owner?.turnId ? { turnId: owner.turnId } : {}),
        ...(owner?.dispatchAttempt !== undefined ? { dispatchAttempt: owner.dispatchAttempt } : {}),
      },
    });
    const currentWorker = (): boolean => findActiveBySessionId(params.sessionId) === ds && ds.worker === w
      && ds.workerGeneration === generation && ds.session.status === 'active' && !w.killed && w.connected === true;
    if (!disposition || !currentWorker()) {
      return jsonRes(res, 503, { ok: false, error: 'native_wake_worker_unavailable' });
    }
    const oldOriginIsLive = (): boolean => !!owner?.turnId
      && ds.managedTurnOrigin?.turnId === owner.turnId
      && ds.managedTurnOrigin?.capability === owner.capability;
    if (disposition === 'stale' || (disposition === 'retained' && !oldOriginIsLive())) {
      return jsonRes(res, 503, { ok: false, error: 'native_wake_owner_changed' });
    }
    if (disposition === 'revoked' && owner?.turnId) {
      // Worker release precedes its ACK. The daemon's revoke event can still
      // be awaiting session-contract persistence, so do not let this hook
      // return while the exact former bearer remains live in the daemon.
      const deadline = performance.now() + 220;
      while (currentWorker() && oldOriginIsLive() && performance.now() < deadline) {
        await new Promise<void>(resolve => setTimeout(resolve, 10));
      }
      if (!currentWorker() || oldOriginIsLive()) {
        return jsonRes(res, 503, { ok: false, error: 'native_wake_revocation_unconfirmed' });
      }
      // A successor (or a rotated turn-bearing capability) is not proof that
      // the old wake became callerless. Releasing it could run A under B's turn.
      if (ds.managedTurnOrigin && !isPolicyOnlyRevocationResidue(ds.managedTurnOrigin, owner)) {
        return jsonRes(res, 503, { ok: false, error: 'native_wake_owner_changed' });
      }
    }
    // The wake cannot claim an IM envelope, even when its text matches a
    // queued turn. Only the actual IM hook may consume that sidecar.
    return jsonRes(res, 200, { ok: true });
  }
  if (ds?.session.status === 'active' && w && !w.killed && w.connected !== false) {
    try {
      w.send({
        type: 'prompt_submitted',
        fingerprint,
        ...(prefix ? { prefix } : {}),
        // 多候选（raw + 一层 unwrapped）时交给 worker 台账做同样的候选消歧；
        // 单候选保持旧消息形状。
        ...(keyCandidates.length > 1 ? { keyCandidates } : {}),
      } satisfies DaemonToWorker, () => {
        /* best-effort notification: callback suppresses unhandled 'error' event on dead IPC */
      });
    } catch { /* IPC gone */ }
  }
  // 当前轮与 worker 报告的排队轮组成一个候选集。hook 不提供 turnId，因此
  // 只有全局唯一精确/前缀匹配才能领取；同正文多候选必须 fail-open，不能按队序猜。
  const turnId = ds?.managedTurnOrigin?.turnId;
  if (!turnId) return jsonRes(res, 404, { ok: false, error: 'no_active_turn' });
  const claimed = claimPromptContextAmongTurnsCandidates(params.sessionId,
    [turnId, ...(ds?.typeAheadPromptTurnIds ?? [])], keyCandidates);
  if (!claimed) return jsonRes(res, 404, { ok: false, error: 'not_found' });
  if (ds?.typeAheadPromptTurnIds?.includes(claimed.turnId)) {
    markTypeAheadPromptClaimed(ds, claimed.turnId);
  }
  jsonRes(res, 200, { ok: true, envelope: claimed.envelope });
});

/** Return only the live bot's normalized native-subagent policy. The session
 * identity is selected by the authenticated URL/capability pair; body bot ids
 * are deliberately ignored so callers cannot read another bot's config. */
const NATIVE_SUBAGENT_RUNTIME_BODY_MAX_BYTES = 2 * 1024;
const NATIVE_SUBAGENT_RUNTIME_BODY_TIMEOUT_MS = 1_000;
const NATIVE_SUBAGENT_RUNTIME_MAX_PREAUTH_IN_FLIGHT = 128;
let nativeSubagentRuntimeNonceStore = createNativeSubagentRuntimeNonceStore();
let nativeSubagentRuntimePreauthInFlight = 0;

function nativeSubagentRuntimeJsonRes(input: {
  req: IncomingMessage;
  res: ServerResponse;
  sessionId: string;
  status: number;
  body: unknown;
  authKind: 'host' | 'capability';
  requestNonce: string;
  key?: string;
}): void {
  const path = new URL(input.req.url ?? '/', 'http://localhost').pathname;
  const port = input.req.socket.localPort;
  if (!port) return jsonRes(input.res, 503, { ok: false, error: 'policy_unavailable' });
  const raw = JSON.stringify(input.body);
  const responseBinding = {
    requestNonce: input.requestNonce,
    method: input.req.method ?? 'POST',
    path,
    port,
    status: input.status,
    body: raw,
    sessionId: input.sessionId,
    larkAppId: cachedLarkAppId,
    bootInstanceId: getDaemonBootId(),
  } as const;
  const responseHeaders: Record<string, string> = { 'content-type': 'application/json' };
  if (input.authKind === 'host') {
    if (!input.key) return jsonRes(input.res, 503, { ok: false, error: 'policy_unavailable' });
    responseHeaders[NATIVE_SUBAGENT_RUNTIME_IPC_HEADERS.responseSignature] =
      signNativeSubagentRuntimeResponse({ ...responseBinding, key: input.key });
    input.res.writeHead(input.status, responseHeaders);
    input.res.end(raw);
    return;
  }

  const ds = findActiveBySessionId(input.sessionId);
  const channelId = ds?.managedTurnOrigin?.originChannelId;
  if (!channelId) {
    logger.warn('[native-subagent-runtime] missing origin channel; returning unsigned proof_unavailable');
    return jsonRes(input.res, 409, { ok: false, error: 'proof_unavailable' });
  }
  const outstanding = managedOriginOutstandingProofs.get(input.sessionId) ?? 0;
  if (outstanding >= MANAGED_ORIGIN_ATTEST_MAX_OUTSTANDING_PER_SESSION) {
    logger.warn('[native-subagent-runtime] proof capacity exhausted; returning unsigned too_many_attestations');
    return jsonRes(input.res, 429, { ok: false, error: 'too_many_attestations' });
  }
  let proofPath: string;
  try {
    proofPath = writeNativeSubagentRuntimeResponseProof({
      dataDir: config.session.dataDir, channelId, nonce: input.requestNonce,
      response: responseBinding,
    });
  } catch (error) {
    logger.warn(`[native-subagent-runtime] could not write response proof: ${error}`);
    return jsonRes(input.res, 409, { ok: false, error: 'proof_unavailable' });
  }
  managedOriginOutstandingProofs.set(input.sessionId, outstanding + 1);
  const cleanupTimer = setTimeout(() => {
    try { unlinkSync(proofPath); } catch { /* expired/already gone */ }
    const remaining = (managedOriginOutstandingProofs.get(input.sessionId) ?? 1) - 1;
    if (remaining > 0) managedOriginOutstandingProofs.set(input.sessionId, remaining);
    else managedOriginOutstandingProofs.delete(input.sessionId);
  }, NATIVE_SUBAGENT_RUNTIME_RESPONSE_PROOF_TTL_MS + 1_000);
  cleanupTimer.unref?.();
  input.res.writeHead(input.status, responseHeaders);
  input.res.end(raw);
}

ipcRoute('POST', '/api/sessions/:sessionId/native-subagent-runtime', async (req, res, params) => {
  // Trusted-host requests were authenticated by the server-wide gate before
  // dispatch. Capability requests are still anonymous until their bounded body
  // and signature have been verified, so cap that slow-body phase globally.
  const preauthLimited = !trustedHostRequestSecrets.has(req);
  if (preauthLimited
    && nativeSubagentRuntimePreauthInFlight >= NATIVE_SUBAGENT_RUNTIME_MAX_PREAUTH_IN_FLIGHT) {
    closeUntrustedRequestAfterResponse(req, res);
    return jsonRes(res, 429, { ok: false, error: 'too_many_native_runtime_requests' });
  }
  if (preauthLimited) nativeSubagentRuntimePreauthInFlight += 1;
  try {
    // 只为「有界地读完并校验是合法 JSON」：鉴权看 header（capability 签名），请求体内容不参与决策（客户端恒发 '{}'）。
    await readBoundedJsonBody<Record<string, unknown>>(
      req,
      NATIVE_SUBAGENT_RUNTIME_BODY_MAX_BYTES,
      NATIVE_SUBAGENT_RUNTIME_BODY_TIMEOUT_MS,
    );
  } catch (err) {
    if (err instanceof IpcBodyTooLargeError || err instanceof IpcBodyTimeoutError) {
      closeUntrustedRequestAfterResponse(req, res);
    }
    return jsonRes(
      res,
      err instanceof IpcBodyTooLargeError
        ? 413
        : err instanceof IpcBodyTimeoutError
          ? 408
          : 400,
      {
        ok: false,
        error: err instanceof IpcBodyTooLargeError
          ? 'body_too_large'
          : err instanceof IpcBodyTimeoutError
            ? 'body_timeout'
            : 'bad_json',
      },
    );
  } finally {
    if (preauthLimited) nativeSubagentRuntimePreauthInFlight -= 1;
  }
  const ds = findActiveBySessionId(params.sessionId);
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  const port = req.socket.localPort;
  if (!port) return jsonRes(res, 503, { ok: false, error: 'policy_unavailable' });
  const hostSecret = trustedHostRequestSecrets.get(req);
  const daemonIdentity = { larkAppId: cachedLarkAppId, bootInstanceId: getDaemonBootId() };
  const hostNonce = hostSecret
    ? nativeSubagentRuntimeHostRequestNonce(req.headers, daemonIdentity)
    : undefined;
  let responseAuth: {
    authKind: 'host' | 'capability';
    key: string;
    requestNonce: string;
  };
  if (hostSecret) {
    if (!hostNonce) return jsonRes(res, 403, { ok: false, error: 'response_challenge_required' });
    responseAuth = { authKind: 'host', key: hostSecret, requestNonce: hostNonce };
  } else {
    const liveOrigin = ds?.managedTurnOrigin;
    const policyCapability = liveOrigin?.policyCapability;
    if (!ds || !policyCapability) {
      return jsonRes(res, 403, { ok: false, error: 'origin_unproven' });
    }
    const verified = verifyNativeSubagentRuntimeCapabilityRequest({
      capability: policyCapability,
      headers: req.headers,
      remoteAddress: req.socket.remoteAddress,
      nonceStore: nativeSubagentRuntimeNonceStore,
      method: req.method ?? 'POST',
      path,
      port,
      sessionId: params.sessionId,
      ...daemonIdentity,
    });
    if (!verified.ok) {
      if (verified.reason === 'capacity_exceeded') {
        return nativeSubagentRuntimeJsonRes({
          req,
          res,
          sessionId: params.sessionId,
          status: 429,
          body: { ok: false, error: 'native_runtime_overloaded' },
          authKind: 'capability',
          key: policyCapability,
          requestNonce: nativeSubagentRuntimeRequestNonce(req.headers) ?? '',
        });
      }
      return jsonRes(res, 403, { ok: false, error: 'origin_unproven' });
    }
    responseAuth = {
      authKind: 'capability',
      key: policyCapability,
      requestNonce: verified.nonce,
    };
  }
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  let runtimeState;
  try { runtimeState = getBot(ds.larkAppId).nativeSubagentRuntimeState; }
  catch { return jsonRes(res, 404, { ok: false, error: 'bot_not_found' }); }
  if (runtimeState.status === 'invalid') {
    return nativeSubagentRuntimeJsonRes({
      req, res, sessionId: params.sessionId, status: 200,
      body: { ok: true, invalidPolicy: true }, ...responseAuth,
    });
  }
  nativeSubagentRuntimeJsonRes({
    req, res, sessionId: params.sessionId, status: 200,
    body: {
      ok: true,
      ...(runtimeState.status === 'valid' ? { policy: runtimeState.policy } : {}),
    },
    ...responseAuth,
  });
});

/**
 * Decide whether the owning daemon must refuse a maintenance `/prune` request
 * (HTTP 409) instead of closing the session.
 *
 * Refuses whenever the daemon still actively holds a live/booting/in-flight
 * in-memory `DaemonSession`, whenever the session is still inside the
 * cold-start grace window, or whenever the durable row no longer qualifies as a
 * disposable scratch (e.g. `cliId` / `lastCliInput` / `pid` appeared after the
 * CLI took its snapshot).
 */
export function __testOnly_sessionPruneRefusalReason(
  current: Session,
  ds: DaemonSession | undefined,
  nowMs: number = Date.now(),
): string | undefined {
  if (current.status === 'closed') return undefined;
  if (ds) {
    if (ds.worker) return 'active_worker';
    if (
      ds.initialStartPending === true
      || ds.workerReady === true
      || ds.pendingRepo === true
      || ds.pendingRepoCommitInFlight === true
      || ds.worktreeCreating === true
      || ds.pendingPrompt !== undefined
      || ds.pendingRawInput !== undefined
      || ds.pendingTurnId !== undefined
      || ds.pendingAcceptedInput !== undefined
      || ds.scheduledStagedInput !== undefined
      || ds.currentTurnId !== undefined
      || ds.activeInteractiveTurn !== undefined
      || ds.startupAutoRetry !== undefined
      || Boolean(ds.adoptedFrom)
      || isSessionLifecycleInFlight(ds)
      || isSessionRestartInFlight(ds)
      || isSessionTransferring(ds)
      || isSessionEffortChangeInFlight(ds)
    ) {
      return 'active_in_memory_session';
    }
    if (isWithinScratchPruneGrace({
      createdAt: current.createdAt,
      lastMessageAt: current.lastMessageAt,
      lastActivityAt: ds.lastMessageAt,
    }, nowMs)) {
      return 'cold_start_grace';
    }
  }
  if (isWithinScratchPruneGrace(current, nowMs)) return 'cold_start_grace';
  if (current.cliLaunchSnapshot) return 'not_prunable_scratch';
  const hasPid = !!(current.pid && isProcessAlive(current.pid));
  if (sessionListDisposition(current, { hasPid, hasBackingSession: false }, nowMs) !== 'prune_scratch') {
    return 'not_prunable_scratch';
  }
  return undefined;
}

// `botmux list` zombie pruning is maintenance, not explicit abandon. Serialize
// against inbound admission and refuse if any backend-neutral durable owner
// became unsettled after the CLI took its liveness snapshot, or if the daemon
// still holds a live/booting/in-grace/non-scratch session.
ipcRoute('POST', '/api/sessions/:sessionId/prune', async (_req, res, params) => {
  const initial = findSessionRecord(params.sessionId);
  if (!initial) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const larkAppId = initial.larkAppId || cachedLarkAppId;
  if (!larkAppId) return jsonRes(res, 503, { ok: false, error: 'bot_not_found' });
  return withBotTurnMutation(larkAppId, async () => {
    const ds = findActiveBySessionId(params.sessionId);
    const current = ds?.session ?? sessionStore.getSession(params.sessionId);
    if (!current) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
    if (rejectProtectedSessionMutation(res, [ds ?? current])) return;
    const refusalReason = __testOnly_sessionPruneRefusalReason(current, ds);
    if (refusalReason) {
      return jsonRes(res, 409, { ok: false, error: refusalReason });
    }
    const r = await closeSession(params.sessionId);
    jsonRes(res, r.ok ? 200 : 502, r);
  });
});

/** Post a dashboard restart's status card into the session's Lark thread/chat,
 *  mirroring the /resume route — so a Feishu-side observer sees why the CLI just
 *  restarted under them and how it ended. Same card as IM `/restart` and the
 *  card button; routing stays the dashboard's own (chat-scope: flat group →
 *  chat message, topic group → threaded reply to the root; thread-scope →
 *  threaded reply). Best-effort; never blocks the HTTP response. */
function dashboardRestartObserver(ds: DaemonSession): RestartObserver {
  const sessionId = ds.session.sessionId;
  const warnUnsettled = (status: string) => {
    if (status === 'failed' || status === 'timed_out') logger.warn(`[restart] dashboard restart of ${sessionId} ${status}`);
  };
  // No-transport session (apiOnly bot or HTTP virtual chat) has no Feishu chat
  // to post into — the raw sendMessage/replyMessage below bypass sessionReply's
  // gate. Best-effort path; a silent skip is correct.
  if (!ds.larkAppId
    || !larkTransportEnabled({ chatId: ds.chatId, apiOnly: getBot(ds.larkAppId).config.apiOnly })) {
    return { source: 'dashboard', notify: warnUnsettled };
  }
  const larkAppId = ds.larkAppId;
  const loc = localeForBot(larkAppId);
  const botCfg = getBot(larkAppId).config;
  const cliName = sessionConfiguredRuntimeDisplayName(ds.session, botCfg.cliRuntime)
    ?? getCliDisplayName(ds.session.cliId ?? botCfg.cliId ?? 'claude-code');
  const post = async (card: string): Promise<string | undefined> => {
    if (ds.scope === 'chat' && ds.chatId) {
      const mode = await getChatMode(larkAppId, ds.chatId, { forceRefresh: true });
      return mode === 'topic' && ds.session.rootMessageId
        ? replyMessage(larkAppId, ds.session.rootMessageId, card, 'interactive', true)
        : sendMessage(larkAppId, ds.chatId, card, 'interactive');
    }
    if (ds.session.rootMessageId) {
      return replyMessage(larkAppId, ds.session.rootMessageId, card, 'interactive', true);
    }
    return undefined;
  };
  const notify = restartStatusCardNotifier({
    larkAppId,
    sessionId,
    render: status => buildRestartStatusCard({ status, cliName, source: 'dashboard', locale: loc }),
    post,
  });
  return {
    source: 'dashboard',
    notify: (status, attemptId) => {
      warnUnsettled(status);
      return notify(status, attemptId);
    },
  };
}

/** Privileged host recovery: worker capabilities and request actor claims do not authorize this route. */
ipcRoute('GET', '/api/sessions/:sessionId/failure-recovery', (req, res, params) => {
  if (!isTrustedHostIpcRequest(req) && !ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  const ds = findActiveBySessionId(params.sessionId);
  const row = ds?.session ?? sessionStore.getOwnedSession(params.sessionId);
  const failure = row?.lastFailedTurn;
  if (!failure) return jsonRes(res, 404, { ok: false, error: 'failure_not_found' });
  return jsonRes(res, 200, { ok: true, sessionId: params.sessionId, failure: {
    turnId: failure.turnId, failedAt: failure.failedAt, errorCode: failure.errorCode,
    originalTurnId: failure.originalTurnId ?? failure.turnId,
    actorBound: !!failure.trustedCaller, recovery: failure.recovery,
    ...(failure.recovery ? { outcome: recoveryOutcomeView(failure, row!.larkAppId ?? '', params.sessionId) } : {}),
  } });
});

ipcRoute('POST', '/api/sessions/:sessionId/failure-recovery', async (req, res, params) => {
  if (!isTrustedHostIpcRequest(req) && !ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  let body: unknown;
  try { body = await readBoundedJsonBody(req, 4096, 1000); }
  catch { return jsonRes(res, 400, { ok: false, error: 'invalid_recovery_request' }); }
  const request = parseFailedTurnRecoveryRequest(body);
  if (!request) return jsonRes(res, 400, { ok: false, error: 'invalid_recovery_request' });
  try {
    const result = await recoverFailedTurn(params.sessionId, request);
    return jsonRes(res, result.ok ? 200 : 409, result);
  } catch {
    return jsonRes(res, 503, { ok: false, error: 'recovery_persistence_unavailable' });
  }
});

function clearDashboardModelPins(appId: string, sessionId?: string): string[] {
  return clearModelPins(appId, sessionId, {
    findActive: findActiveBySessionId,
    assertMutable(ds) {
      const reason = isSessionTransferring(ds) ? 'transferring' : isSessionRestartInFlight(ds) ? 'restarting'
        : isSessionEffortChangeInFlight(ds) ? 'effort_change' : undefined;
      if (reason) throw new ModelPinBusyError([{ sessionId: ds.session.sessionId, reason }]);
    },
    publish(id) {
      dashboardEventBus.publish({ type: 'session.update', body: { sessionId: id, patch: { modelPin: null } } });
      const ds = findActiveBySessionId(id);
      if (ds) try { scheduleActiveRuntimePatch(ds); } catch (error) { logger.warn(`Pin card refresh failed: ${String(error)}`); }
    },
  });
}

ipcRoute('GET', '/api/bots/:appId/model-pins', (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 403, { ok: false, error: 'host_management_required' });
  if (params.appId !== cachedLarkAppId) return jsonRes(res, 404, { ok: false });
  return jsonRes(res, 200, { ok: true, ...botModelPins(params.appId, findActiveBySessionId) });
});
ipcRoute('DELETE', '/api/bots/:appId/model-pins', async (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 403, { ok: false, error: 'host_management_required' });
  if (params.appId !== cachedLarkAppId) return jsonRes(res, 404, { ok: false });
  return withBotTurnMutation(params.appId, () => {
    try { return jsonRes(res, 200, { ok: true, cleared: clearDashboardModelPins(params.appId) }); }
    catch (error) {
      const body = modelPinClearError(error);
      return jsonRes(res, body.error === 'session_not_found' ? 404 : 409, body);
    }
  });
});
ipcRoute('DELETE', '/api/sessions/:sessionId/model-pin', async (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 403, { ok: false, error: 'host_management_required' });
  const appId = cachedLarkAppId;
  return withBotTurnMutation(appId, () => {
    try { return jsonRes(res, 200, { ok: true, cleared: clearDashboardModelPins(appId, params.sessionId) }); }
    catch (error) {
      const body = modelPinClearError(error);
      return jsonRes(res, body.error === 'session_not_found' ? 404 : 409, body);
    }
  });
});

ipcRoute('POST', '/api/sessions/:sessionId/restart', async (_req, res, params) => {
  const initial = findActiveBySessionId(params.sessionId);
  if (!initial) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  return withBotTurnMutation(initial.larkAppId, () => {
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (isSessionTransferring(ds)) {
    return jsonRes(res, 409, { ok: false, error: 'session_transferring' });
  }
  // Adopt/observed sessions: botmux never owned the CLI — restarting would kill
  // the user's real tmux/zellij pane. Hard-reject (the worker self-guards too).
  if (ds.adoptedFrom || ds.initConfig?.adoptMode) {
    return jsonRes(res, 409, { ok: false, error: 'adopt_restart_unsupported' });
  }
  // Every REMOTE backend owns a remote lineage that destroy + respawn would
  // sever or replace (for mojo the worker restart actively cancels the remote
  // session and cold-boots a context-less replacement). Reject at the daemon
  // boundary so the dashboard never reports HTTP 200 for a lineage-destroying
  // restart.
  if (isRemoteBackendSession(ds)) {
    return jsonRes(res, 409, {
      ok: false,
      error: 'remote_restart_unsupported',
      message: t('cmd.restart.remote_unsupported', undefined, localeForBot(ds.larkAppId)),
    });
  }
  if (rejectProtectedSessionMutation(res, [ds], { allowActivationReplay: true })) return;
  // A correlated restart (IM /restart, card, crash auto-restart, an earlier
  // click) is still in flight. Joining it would silently drop what this click
  // is for — the operator usually just saved env / model / tool binding, and
  // the in-flight attempt carries the snapshot from before that edit — while
  // a second physical restart would race the first. Refuse; the operator
  // retries once the session is back. (Before #1863 this sent an uncorrelated
  // restart that left the session `worker_busy` until a manual /restart.)
  if (isSessionRestartInFlight(ds)) {
    return jsonRes(res, 409, {
      ok: false,
      error: 'restart_in_progress',
      message: t('cmd.restart.busy', undefined, localeForBot(ds.larkAppId)),
    });
  }
  const cliId = ds.session.cliId ?? 'unknown';
  const sessionId = params.sessionId;
  // Live worker → in-place CLI restart (kills the CLI, respawns with --resume);
  // 捎带最新 per-bot env：dashboard 改完 env 后重启才真正生效（与 /restart 同逻辑）。
  // Worker gone but the session still active (idle-suspended over the per-bot
  // cap, lazy-restored after a daemon restart, crash-loop-stopped) → revive it,
  // so the dashboard isn't a dead-end: the resume button only shows for closed
  // sessions. Both go through the restart coordinator exactly like the Feishu
  // card button and IM /restart: the in-worker respawn emits no second
  // `ready`, so only the attemptId-matched restart_result lifts the
  // workerReady fence (#1863); and a worker-less restart first tears down a
  // still-alive pane, so the revive is a real relaunch rather than a reattach
  // to the wedged CLI — and its result can update the status card.
  const revived = !ds.worker || ds.worker.killed;
  const restart = requestSessionRestart(ds, dashboardRestartObserver(ds), { allowUnconfirmedActivationReplay: true });
  if (!restart) return jsonRes(res, 409, { ok: false, error: 'session_transferring' });
  if (restart.startFailure) {
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(restart.startFailure.error) });
  }
  return jsonRes(res, 200, { ok: true, sessionId, cliId, revived });
  });
});

/** Materialize a dormant active session for a local `botmux list` attach.
 * Unlike restart, this is idempotent when a live worker already exists: a Lark
 * message may race the local picker, and that race must never restart an active
 * turn. Empty input re-attaches/cold-resumes without creating a model turn. */
ipcRoute('POST', '/api/sessions/:sessionId/wake', async (req, res, params) => {
  const initial = findActiveBySessionId(params.sessionId);
  if (!initial) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  const acquireTimeoutMs = sessionWakeAcquireTimeoutMs(
    req.headers[SESSION_WAKE_DEADLINE_HEADER],
  );
  const mutation = await tryWithBotTurnMutation(initial.larkAppId, acquireTimeoutMs, () => {
    // A picker that exits aborts its fetch. If the request was queued behind an
    // admitted turn, never materialize the session after that caller is gone.
    if (req.aborted || res.destroyed) return;
    const ds = findActiveBySessionId(params.sessionId);
    if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
    if (isSessionTransferring(ds)) {
      return jsonRes(res, 409, { ok: false, error: 'session_transferring' });
    }
    if (ds.adoptedFrom || ds.initConfig?.adoptMode) {
      return jsonRes(res, 409, { ok: false, error: 'adopt_wake_unsupported' });
    }
    // Every REMOTE backend (riff / mojo) owns a remote lineage that a local
    // forkWorker cold-boot would sever or replace — the same reason /restart
    // rejects them. A dormant remote session cold-resumes from its own lineage
    // on the next message, never from a picker-driven local wake.
    if (isRemoteBackendSession(ds)) {
      return jsonRes(res, 409, { ok: false, error: 'remote_wake_unsupported' });
    }
    if (rejectProtectedSessionMutation(res, [ds])) return;

    const cliId = ds.session.cliId ?? 'unknown';
    if (ds.worker && !ds.worker.killed) {
      return jsonRes(res, 200, {
        ok: true,
        sessionId: params.sessionId,
        cliId,
        woke: false,
        reason: 'already_running',
      });
    }
    if (!forkWorker(ds, '', ds.hasHistory)) {
      return jsonRes(res, 409, { ok: false, error: 'wake_refused' });
    }
    jsonRes(res, 200, { ok: true, sessionId: params.sessionId, cliId, woke: true });
  });
  if (!mutation.acquired && !res.destroyed) {
    jsonRes(res, 409, { ok: false, error: 'wake_mutation_timeout' });
  }
});

type ManualSuspendPlan =
  | { kind: 'transferring' | 'adopt' | 'protected' | 'no_worker' | 'not_suspendable' | 'suspend' }
  | { kind: 'defer'; waits: ReturnType<typeof manualSuspendWaits> };

function planManualSuspend(ds: DaemonSession): ManualSuspendPlan {
  if (isSessionTransferring(ds)) return { kind: 'transferring' };
  // An adopted worker belongs to the user's terminal.
  if (ds.adoptedFrom || ds.initConfig?.adoptMode) return { kind: 'adopt' };
  if (protectedSessionMutationReasons(ds).length > 0) return { kind: 'protected' };
  // An absent worker already satisfies the request, even if the session still looks busy.
  if (!ds.worker || ds.worker.killed) return { kind: 'no_worker' };
  if (!isSuspendableBackendType(ds.initConfig?.backendType)) return { kind: 'not_suspendable' };
  const waits = manualSuspendWaits(ds);
  return waits.waitingFor.length > 0 ? { kind: 'defer', waits } : { kind: 'suspend' };
}

/** Manually suspend one active session: kill the worker + CLI/pane, session
 *  stays active and cold-resumes from its transcript on the next message —
 *  the same semantics the idle-worker sweeper applies over the live cap.
 *  Primary use: `botmux suspend --isolated` after a credential rotation, so
 *  isolated bots' next cold spawn re-provisions the freshest creds. */
ipcRoute('POST', '/api/sessions/:sessionId/suspend', async (_req, res, params) => {
  const initial = findActiveBySessionId(params.sessionId);
  if (!initial) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  return withBotTurnMutation(initial.larkAppId, async () => {
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  const plan = planManualSuspend(ds);
  if (plan.kind === 'transferring') {
    return jsonRes(res, 409, { ok: false, error: 'session_transferring' });
  }
  if (plan.kind === 'adopt') {
    return jsonRes(res, 409, { ok: false, error: 'adopt_suspend_unsupported' });
  }
  if (plan.kind === 'protected') {
    rejectProtectedSessionMutation(res, [ds]);
    return;
  }
  if (!ds.worker || ds.worker.killed) {
    // Worker already gone (idle-suspended / crash-stopped / a failed cold
    // launch). The goal state is reached; still cancel any bulk
    // prompt-injection cold-resume obligation so the reconciler does not
    // re-fork a session the operator just suspended. Fail closed if the
    // durable clear cannot be written.
    if (!clearPromptInjectionResumeForExternalSuspend(params.sessionId)) {
      return jsonRes(res, 503, { ok: false, error: 'suspend_state_write_failed' });
    }
    return jsonRes(res, 200, { ok: true, sessionId: params.sessionId, suspended: false, reason: 'no_live_worker' });
  }
  if (plan.kind === 'defer') {
    queueManualSuspend(ds, plan.waits);
    return jsonRes(res, 200, {
      ok: true, sessionId: params.sessionId, suspended: false, reason: 'deferred', ...plan.waits,
    });
  }
  if (plan.kind === 'not_suspendable') {
    return jsonRes(res, 409, { ok: false, error: 'backend_not_suspendable' });
  }
  if (!await suspendWorkerAsync(ds, 'manual_suspend')) {
    // The backend is nominally suspendable, so false means the exact backing
    // teardown could not be positively verified (or a last-moment ownership
    // guard refused). Never report dormant success in that state.
    return jsonRes(res, 409, { ok: false, error: 'suspend_failed' });
  }
  jsonRes(res, 200, { ok: true, sessionId: params.sessionId, suspended: true });
  });
});

/**
 * Preview or execute age-based idle suspension for THIS daemon. This operator
 * route is host-only even in tests/dev servers: loopback alone is not identity.
 * Preview is read-only; execution re-evaluates the strict candidate set after
 * every already-admitted turn has drained.
 */
ipcRoute('POST', '/api/maintenance/suspend-idle', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  }
  if (coordinationModeIsPrimary()) {
    return jsonRes(res, 409, { ok: false, error: 'durable_primary_unsupported' });
  }

  let body: { execute?: unknown; olderThanMs?: unknown };
  try { body = await readJsonBody(req, 4_096); }
  catch (error) {
    return jsonRes(
      res,
      error instanceof JsonBodyTooLargeError ? 413 : 400,
      { ok: false, error: error instanceof JsonBodyTooLargeError ? 'body_too_large' : 'bad_json' },
    );
  }
  if (typeof body.execute !== 'boolean') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_execute' });
  }
  if (typeof body.olderThanMs !== 'number'
    || !Number.isSafeInteger(body.olderThanMs) || body.olderThanMs <= 0) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_older_than_ms' });
  }

  const registry = getActiveSessionsRegistry();
  if (!registry) return jsonRes(res, 503, { ok: false, error: 'session_registry_unavailable' });
  const runtimeAppIds = new Set(
    [...registry.values()].map(ds => ds.larkAppId).filter(Boolean),
  );
  if (runtimeAppIds.size > 1
    || (cachedLarkAppId && runtimeAppIds.size === 1 && !runtimeAppIds.has(cachedLarkAppId))) {
    return jsonRes(res, 409, { ok: false, error: 'ambiguous_daemon_scope' });
  }
  const larkAppId = cachedLarkAppId || [...runtimeAppIds][0];
  if (!larkAppId) return jsonRes(res, 503, { ok: false, error: 'daemon_scope_unavailable' });

  const options = { olderThanMs: body.olderThanMs };
  if (!body.execute) {
    const candidates = selectIdleSuspendCandidates(registry, options);
    return jsonRes(res, 200, {
      ok: true,
      execute: false,
      larkAppId,
      olderThanMs: body.olderThanMs,
      candidates,
      suspended: [],
      failures: [],
      affected: 0,
    });
  }

  const result = await sweepIdleWorkersByAgeAfterTurnDrain(larkAppId, registry, options);
  if (result === null) {
    return jsonRes(res, 409, { ok: false, error: 'mutation_gate_busy' });
  }
  for (const candidate of result.suspended) {
    logger.info(
      `[idle-suspend] reason=idle_timeout session=${candidate.sessionId} bot=${larkAppId} `
      + `lastActivity=${new Date(candidate.lastActivityAt).toISOString()} `
      + `releaseRequested=${candidate.processTypes.join(',')} `
      + `backingReleased=${candidate.backingReleased === true} `
      + `workerRetirementRequested=${candidate.workerRetirementRequested === true}`,
    );
  }
  for (const failure of result.failures) {
    logger.warn(
      `[idle-suspend] reason=idle_timeout session=${failure.candidate.sessionId} bot=${larkAppId} `
      + `result=${failure.error}`,
    );
  }
  return jsonRes(res, 200, {
    ok: result.failures.length === 0,
    execute: true,
    larkAppId,
    olderThanMs: body.olderThanMs,
    candidates: result.candidates,
    suspended: result.suspended,
    failures: result.failures,
    affected: result.suspended.length,
  });
});

/**
 * Count host-overload降压 candidates for THIS daemon's scope, so the alert card
 * can show "僵尸 N / 闲置 M" before the owner clicks. Both counts are local to
 * THIS daemon: its session store is bot-scoped, and live workers only exist in
 * their owning process. The card handler sums every daemon's response. Mirrors
 * the exact classification the sweep uses so the preview matches a click.
 */
ipcRoute('GET', '/api/host-overload/counts', (_req, res) => {
  const stopped = sessionStore.listSessions().filter(s => s.status === 'active' && isSessionStopped(s)).length;
  // Use the SAME strict selector as the manual sweep so the card's「闲置 N」
  // is exactly the number a click can act on (never a larger, looser count).
  const registry = getActiveSessionsRegistry();
  const idle = registry
    ? selectIdleSuspendCandidates(registry, { olderThanMs: 1, now: Date.now() }).length
    : 0;
  jsonRes(res, 200, { ok: true, stopped, idle });
});

/**
 * Bulk host-overload降压 sweep, driven by the overload-alert card buttons.
 * `mode`:
 *   - `clean_stopped`: close stopped zombie sessions (dead CLI + no exact
 *     persistent backing) from THIS daemon's bot-scoped session store. The
 *     card handler fans this mode out to every online daemon.
 *   - `suspend_idle`: suspend THIS daemon's own idle (non-busy, suspendable,
 *     non-adopt) live workers. Live workers only exist in their owning daemon's
 *     process, so the card handler fans this mode out to every online daemon.
 * Returns `{ ok, mode, affected }` — `affected` counts sessions acted on here.
 */
ipcRoute('POST', '/api/host-overload/sweep', async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ mode?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const mode = body?.mode;

  if (mode === 'clean_stopped') {
    const stopped = sessionStore.listSessions().filter(s => s.status === 'active' && isSessionStopped(s));
    let affected = 0;
    for (const s of stopped) {
      try {
        const r = await closeSession(s.sessionId);
        // Only count sessions this call actually closed. A concurrent action in
        // this daemon may already have closed the same record.
        if (r.ok && !r.alreadyClosed) affected++;
      } catch (err) {
        logger.warn(`[overload-sweep] close failed for ${s.sessionId.slice(0, 8)}: ${ipcErrorText(err)}`);
      }
    }
    logger.info(`[overload-sweep] clean_stopped: closed ${affected}/${stopped.length} zombie session(s)`);
    return jsonRes(res, 200, { ok: true, mode, affected });
  }

  if (mode === 'suspend_idle') {
    // This daemon's own idle live workers only. Keep the historical async
    // suspend path (it flushes the session controller) but select candidates
    // with the SAME strict selector as the operator age sweep and the CPU
    // policy: never touch adopt, mid-turn, background-task, accepted-input,
    // scheduled-run, activation, keep-alive or idle-auto-compact sessions.
    const registry = getActiveSessionsRegistry();
    if (!registry) return jsonRes(res, 503, { ok: false, error: 'session_registry_unavailable' });
    const candidates = selectIdleSuspendCandidates(registry, {
      olderThanMs: 1,
      now: Date.now(),
    });
    const bySessionId = new Map(
      [...registry.values()].map(ds => [ds.session.sessionId, ds] as const),
    );
    let affected = 0;
    for (const candidate of candidates) {
      const ds = bySessionId.get(candidate.sessionId);
      if (!ds) continue;
      try {
        if (await suspendWorkerAsync(ds, 'host_overload_suspend')) affected++;
      } catch (err) {
        logger.warn(`[overload-sweep] suspend failed for ${candidate.sessionId.slice(0, 8)}: ${ipcErrorText(err)}`);
      }
    }
    logger.info(`[overload-sweep] suspend_idle(manual): suspended ${affected} idle worker(s)`);
    return jsonRes(res, 200, { ok: true, mode, affected });
  }

  return jsonRes(res, 400, { ok: false, error: 'bad_mode' });
});

/**
 * tmux upgrade: suspend (or, with dryRun, only count) THIS daemon's idle tmux
 * sessions on the server being replaced, so it can empty out and be recreated
 * from the upgraded binary. Driven by the primary daemon's tmux-upgrade card /
 * idle-switch monitor, which fans this out to every online daemon.
 *
 * Execution goes through the same bot-turn mutation gate and per-candidate
 * re-check as the maintenance idle sweep: a session that starts a turn while
 * earlier candidates are being suspended is skipped, never interrupted. A busy
 * gate answers 409 so the caller counts this daemon as not done.
 */
ipcRoute('POST', '/api/tmux-upgrade/suspend-idle', async (req, res) => {
  const body = await readJsonBodyOrBadJson<unknown>(req, res);
  if (body === BAD_JSON) return;
  const request = parseTmuxSwitchSuspendRequest(body);
  if (!request) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  const registry = getActiveSessionsRegistry();
  if (!registry) return jsonRes(res, 503, { ok: false, error: 'session_registry_unavailable' });
  const socketName = request.socketName ?? undefined;
  const candidates = selectTmuxSwitchCandidates(registry, { socketName, olderThanMs: request.olderThanMs });
  if (request.dryRun) return jsonRes(res, 200, { ok: true, candidates: candidates.length, affected: 0 });
  if (candidates.length === 0) return jsonRes(res, 200, { ok: true, candidates: 0, affected: 0 });
  const runtimeAppIds = new Set([...registry.values()].map(ds => ds.larkAppId).filter(Boolean));
  // The turn-mutation gate is per app. Never drain one bot while acting on a
  // mixed/transferred registry: fail closed exactly like the maintenance sweep.
  if (runtimeAppIds.size > 1
    || (cachedLarkAppId && runtimeAppIds.size === 1 && !runtimeAppIds.has(cachedLarkAppId))) {
    return jsonRes(res, 409, { ok: false, error: 'ambiguous_daemon_scope' });
  }
  const larkAppId = cachedLarkAppId || (runtimeAppIds.size === 1 ? [...runtimeAppIds][0] : undefined);
  if (!larkAppId) return jsonRes(res, 503, { ok: false, error: 'daemon_scope_unavailable' });
  const selected = new Set(candidates.map(c => c.sessionId));
  const result = await suspendSelectedIdleCandidatesAfterTurnDrain(larkAppId, registry, selected, {
    olderThanMs: request.olderThanMs,
    reason: 'tmux_upgrade_switch',
  });
  if (result === null) return jsonRes(res, 409, { ok: false, error: 'mutation_gate_busy' });
  for (const failure of result.failures) {
    logger.info(`[tmux-upgrade] not suspended ${failure.candidate.sessionId.slice(0, 8)}: ${failure.error}`);
  }
  logger.info(`[tmux-upgrade] suspended ${result.suspended.length}/${candidates.length} idle tmux session(s) for the server switch`);
  return jsonRes(res, 200, { ok: true, candidates: candidates.length, affected: result.suspended.length });
});

/** 会话级 CLI IPC（slash/cd）的调用方证明：trusted-host（.dashboard-secret HMAC，
 *  外层 gate 已验）直接放行；否则（沙箱/读隔离 CLI 读不到 secret，走
 *  routeHasNarrowUntrustedAuth 窄孔进来）必须出示该会话当前轮换的 capability，
 *  与 daemon 活跃记录里的 managedTurnOrigin 比对（/api/asks 同款姿势）。
 *  capability 只证明「我是这个会话当前这一轮的 CLI」——绑定 URL sessionId，
 *  拿到别的 sessionId 也伪造不了它的 capability。会话不存在时对未签名调用方
 *  同样回 origin_unproven，不提供「哪些 sessionId 活跃」的探针。 */
export function sessionCliIpcAuth(
  req: IncomingMessage,
  ds: DaemonSession | undefined,
  sessionId: string,
  body: Record<string, unknown> | undefined,
  opts: { allowReceiver?: boolean } = {},
): { ok: true } | { ok: false; error: string } {
  const claimedAttempt = typeof body?.originDispatchAttempt === 'number'
    && Number.isSafeInteger(body.originDispatchAttempt)
    && body.originDispatchAttempt > 0
    ? body.originDispatchAttempt
    : undefined;
  const decision = authorizeSessionScopedIpc({
    trustedHost: isTrustedHostIpcRequest(req),
    sessionExists: !!ds,
    receiverSession: !!ds?.session.vcMeetingReceiver,
    // close/slash/cd 是 managed action，默认拒绝 receiver；claim 只读 daemon 自有
    // 本轮非凭证上下文（reminder/whiteboard），读自己本轮 reminder 非提权，单独放开。
    allowReceiver: opts.allowReceiver === true,
    sessionId,
    liveOrigin: ds?.managedTurnOrigin,
    claimedCapability: typeof body?.originCapability === 'string' ? body.originCapability : undefined,
    claimedTurnId: typeof body?.originTurnId === 'string' ? body.originTurnId : undefined,
    claimedDispatchAttempt: claimedAttempt,
  });
  if (!decision.ok) {
    if (ds && typeof logOriginAuthRefusal === 'function') {
      logOriginAuthRefusal(sessionId, 'session_cli_ipc', !ds.managedTurnOrigin?.turnId ? 'no_live_origin' : decision.error, ds);
    }
    return { ok: false, error: decision.error };
  }
  return { ok: true };
}

const activeProjectImportDeliveries = new Map<string, import('../services/project-import-notifications.js').ProjectImportSnapshot>();
function rememberActiveProjectImportDelivery(
  turnLeaseKey: string,
  snapshot: import('../services/project-import-notifications.js').ProjectImportSnapshot,
): void {
  activeProjectImportDeliveries.delete(turnLeaseKey);
  activeProjectImportDeliveries.set(turnLeaseKey, snapshot);
  while (activeProjectImportDeliveries.size > 512) {
    const oldest = activeProjectImportDeliveries.keys().next().value;
    if (oldest === undefined) break;
    activeProjectImportDeliveries.delete(oldest);
  }
}

/** A peer reads only its own authoritative source snapshot; this is not a
 * model-facing general transcript/session enumeration API. */
ipcRoute('POST', '/api/project-workstream/source', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req, 8192).catch(() => undefined);
  if (body?.sourceLarkAppId !== cachedLarkAppId || typeof body.sourceSessionId !== 'string') {
    return jsonRes(res, 404, { ok: false, error: 'source_session_unavailable' });
  }
  const source = await localProjectAttachmentSource(cachedLarkAppId, body.sourceSessionId);
  return source ? jsonRes(res, 200, { ok: true, source })
    : jsonRes(res, 404, { ok: false, error: 'source_session_unavailable' });
});

ipcRoute('POST', '/api/project-workstream/claim-source', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req, 8192).catch(() => undefined);
  if (!body || body.sourceLarkAppId !== cachedLarkAppId || typeof body.sourceSessionId !== 'string'
    || typeof body.chatId !== 'string' || typeof body.rootMessageId !== 'string'
    || typeof body.claimantUnionId !== 'string' || typeof body.claimantLarkAppId !== 'string'
    || typeof body.claimantOpenId !== 'string'
    || (body.via !== 'human_turn_attach' && body.via !== 'topic_card_confirm')
    || (body.expectedRouteRevision !== undefined && (!Number.isSafeInteger(body.expectedRouteRevision) || Number(body.expectedRouteRevision) < 1))) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_workstream_source' });
  }
  const result = await localClaimOwnerlessProjectSource(body as unknown as ClaimOwnerlessProjectSourceInput);
  if (!result) return jsonRes(res, 404, { ok: false, error: 'source_session_unavailable' });
  return jsonRes(res, result.ok ? 200 : isProjectWorkstreamForbiddenError(result.error) ? 403 : 400, result);
});

ipcRoute('POST', '/api/sessions/:sessionId/project-workstream', async (req, res, params) => {
  const workstreamErrorRes = (status: number, error: string) => {
    const hint = projectWorkstreamErrorHint(error);
    return jsonRes(res, status, { ok: false, error, ...(hint ? { hint } : {}) });
  };
  const body = await readJsonBody<Record<string, unknown>>(req, 16 * 1024).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  const currentTurnProof = authorizeSessionScopedIpc({
    trustedHost: false, sessionExists: !!ds, receiverSession: !!ds?.session.vcMeetingReceiver,
    allowReceiver: false, sessionId: params.sessionId, liveOrigin: ds?.managedTurnOrigin,
    claimedCapability: typeof body?.originCapability === 'string' ? body.originCapability : undefined,
    claimedTurnId: typeof body?.originTurnId === 'string' ? body.originTurnId : undefined,
    claimedDispatchAttempt: typeof body?.originDispatchAttempt === 'number' ? body.originDispatchAttempt : undefined,
  });
  if (!currentTurnProof.ok) return jsonRes(res, 403, { ok: false, error: currentTurnProof.error });
  if (!ds || ds.chatType !== 'group' || ds.session.vcMeetingReceiver || sessionTransportDisabled(ds)) {
    return workstreamErrorRes(403, 'project_coordinator_required');
  }
  const turn = ds.managedTurnOrigin?.turnId;
  const admittedOrigin = ds.managedTurnOrigin;
  const admittedCapability = admittedOrigin?.capability;
  const caller = ds.managedTurnOrigin?.trustedCaller
    ?? (ds.activeInteractiveTurn?.turnId === turn ? ds.activeInteractiveTurn?.caller : undefined)
    ?? (turn ? dispatchCallerFromReply(ds.larkAppId, ds.session.replyTargets?.[turn]) : undefined);
  const directHuman = isDirectHumanTurnCaller(caller);
  const asyncTurn = !caller && ds.scope === 'chat' && turn ? ds.idempotentAsyncTurns?.get(turn) : undefined;
  const importSnapshot = asyncTurn && asyncTurn.kind === 'turn'
    && asyncTurn.ownerLarkAppId === ds.larkAppId && !asyncTurn.postBarrierFault
    ? activeProjectImportDeliveries.get(asyncTurn.key)
    : undefined;
  const isImportNoticeTurn = !directHuman && !!importSnapshot && importSnapshot.chatId === ds.chatId;
  if (!directHuman && !isImportNoticeTurn) {
    logger.warn(
      `[project-workstream] denied reason=actor_nonhuman session=${params.sessionId} `
      + `action=${typeof body?.action === 'string' ? body.action : 'unknown'} `
      + `sender_type=${caller?.senderType ?? 'none'} caller_source=${caller?.source ?? 'none'}`,
    );
    return workstreamErrorRes(403, 'actor_nonhuman');
  }
  let ownerKey: string | undefined;
  if (directHuman) {
    ownerKey = await projectHumanCallerKey(caller);
    if (!ownerKey || !caller.requestUserOpenId
      || !canOperate(ds.larkAppId, ds.chatId, caller.requestUserOpenId, caller.requestUserUnionId)
      || findActiveBySessionId(params.sessionId) !== ds || ds.managedTurnOrigin?.turnId !== turn
      || ds.managedTurnOrigin !== admittedOrigin || ds.managedTurnOrigin?.capability !== admittedCapability) {
      return workstreamErrorRes(403, 'project_attachment_actor_unproven');
    }
  } else {
    const admittedNoticeOwner = JSON.stringify([
      ds.session.larkAppId, ds.session.ownerOpenId, ds.session.ownerUnionId,
    ]);
    ownerKey = await projectSessionOwnerKey({
      larkAppId: ds.larkAppId, ownerOpenId: ds.session.ownerOpenId, ownerUnionId: ds.session.ownerUnionId,
    });
    if (findActiveBySessionId(params.sessionId) !== ds || ds.managedTurnOrigin?.turnId !== turn
      || ds.managedTurnOrigin !== admittedOrigin || ds.managedTurnOrigin?.capability !== admittedCapability
      || JSON.stringify([ds.session.larkAppId, ds.session.ownerOpenId, ds.session.ownerUnionId]) !== admittedNoticeOwner) {
      return workstreamErrorRes(403, 'project_attachment_actor_unproven');
    }
    if (!ownerKey || (ds.session.ownerOpenId && !canHumanOperateBot(ds.larkAppId, ds.session.ownerOpenId))) {
      return workstreamErrorRes(403, 'project_coordinator_owner_required');
    }
  }
  if (!body || typeof body.action !== 'string') return jsonRes(res, 400, { ok: false, error: 'invalid_workstream_action' });
  const fields = new Set(['action', 'sourceSessionId', 'sourceLarkAppId', 'rootMessageId', 'title', 'purpose',
    'expectedRevision', 'grant', 'claimOwner', 'status', 'content', 'remaining', 'milestone', 'progress', 'mode',
    'originCapability', 'originTurnId', 'originDispatchAttempt', 'sessionId']);
  if (Object.keys(body).some(key => !fields.has(key))
    || (body.claimOwner !== undefined && typeof body.claimOwner !== 'boolean')
    || (body.expectedRevision !== undefined && (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 1))
    || (body.progress !== undefined && (!Number.isInteger(body.progress) || Number(body.progress) < 0 || Number(body.progress) > 100))) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_workstream_fields' });
  }
  for (const key of ['sourceSessionId', 'sourceLarkAppId', 'rootMessageId', 'title', 'purpose', 'grant', 'status', 'content', 'remaining', 'milestone']) {
    if (body[key] !== undefined && typeof body[key] !== 'string') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_workstream_fields' });
    }
  }
  const string = (key: string) => typeof body[key] === 'string' ? body[key] as string : undefined;
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === 'string' && (value.length > 2000 || value.includes('\0'))) {
      return jsonRes(res, 400, { ok: false, error: `invalid_${key}` });
    }
  }
  try {
    const sourceSessionId = string('sourceSessionId') ?? '';
    const sourceLarkAppId = string('sourceLarkAppId') ?? '';
    const rootMessageId = string('rootMessageId') ?? '';
    const request: {
      sourceSessionId: string;
      sourceLarkAppId: string;
      rootMessageId: string;
      title?: string;
      purpose?: string;
      expectedRevision?: number;
    } = {
      sourceSessionId, sourceLarkAppId, rootMessageId, title: string('title'), purpose: string('purpose'),
      expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
    };
    if (isImportNoticeTurn) {
      const actionAllowed = body.action === 'inspect'
        || body.action === 'confirm'
        || body.action === 'attach'
        || body.action === 'rename';
      const sourceMatchesNotice = body.action === 'rename'
        ? (!sourceSessionId || sourceSessionId === importSnapshot!.sessionId)
          && (!sourceLarkAppId || sourceLarkAppId === importSnapshot!.larkAppId)
          && rootMessageId === importSnapshot!.rootMessageId
        : sourceSessionId === importSnapshot!.sessionId
          && sourceLarkAppId === importSnapshot!.larkAppId
          && rootMessageId === importSnapshot!.rootMessageId;
      if (!actionAllowed || body.claimOwner === true || !!string('grant') || !sourceMatchesNotice) {
        throw new Error('actor_nonhuman');
      }
    }
    if (body.action === 'grant') {
      if (!directHuman || !caller?.requestUserOpenId) throw new Error('actor_nonhuman');
      const source = await localProjectAttachmentSource(ds.larkAppId, ds.session.sessionId);
      const mode = readGroupCollaborationMode(config.session.dataDir, ds.chatId);
      if (!source || source.scope !== 'thread' || !mode?.coordinatorAppId || mode.mode !== 'project') {
        throw new Error('source_owner_authorization_required');
      }
      if (!source.ownerKey) {
        throw new Error('source_owner_unknown');
      }
      if (findActiveBySessionId(params.sessionId) !== ds || ds.managedTurnOrigin?.turnId !== turn
        || ds.managedTurnOrigin !== admittedOrigin || ds.managedTurnOrigin?.capability !== admittedCapability
        || !canOperate(ds.larkAppId, ds.chatId, caller.requestUserOpenId, caller.requestUserUnionId)
        || source.chatId !== ds.chatId || source.rootMessageId !== ds.session.rootMessageId
        || source.routeRevision !== (ds.session.projectRouteRevision ?? 1)) {
        throw new Error('source_route_mismatch');
      }
      const grant = issueProjectSourceGrant({
        dataDir: config.session.dataDir, secret: loadOrCreateDispatchReportBindingSecret(config.session.dataDir),
        callerOwnerKey: ownerKey, source: {
          sourceSessionId: source.sessionId, sourceLarkAppId: source.larkAppId,
          rootMessageId: source.rootMessageId, routeRevision: source.routeRevision, ownerKey: source.ownerKey,
        }, targetChatId: ds.chatId, coordinatorAppId: mode.coordinatorAppId,
      });
      return jsonRes(res, 200, { ok: true, grantId: grant.id, expiresAt: grant.expiresAt });
    }
    if (ds.scope !== 'chat') throw new Error('project_coordinator_required');
    let coordinatorOwnerStillValid: (() => boolean) | undefined;
    if (body.action === 'attach' || body.action === 'confirm' || body.action === 'status') {
      // Report validation binds an imported workstream to this coordinator
      // session's owner. Registering or rebinding it from another operator's
      // turn (or in an ownerless session) would succeed here yet make every
      // later report fail, so refuse explicitly before any write.
      const coordinatorOwnerIdentity = () => JSON.stringify([
        ds.session.larkAppId, ds.session.ownerOpenId, ds.session.ownerUnionId,
      ]);
      const admittedOwnerIdentity = coordinatorOwnerIdentity();
      coordinatorOwnerStillValid = () => coordinatorOwnerIdentity() === admittedOwnerIdentity;
      const coordinatorOwnerKey = await projectSessionOwnerKey({
        larkAppId: ds.larkAppId, ownerOpenId: ds.session.ownerOpenId, ownerUnionId: ds.session.ownerUnionId,
      });
      if (!coordinatorOwnerKey || coordinatorOwnerKey !== ownerKey || !coordinatorOwnerStillValid()) {
        throw new Error('project_coordinator_owner_required');
      }
    }
    if (body.action === 'attach' && body.claimOwner === true) {
      if (!directHuman || !caller?.requestUserOpenId || !ownerKey.startsWith('union:')) {
        throw new Error(directHuman ? 'project_attachment_actor_unproven' : 'actor_nonhuman');
      }
      if (string('grant')) throw new Error('invalid_workstream_fields');
      const claimResult = await claimOwnerlessProjectSource({
        sourceLarkAppId,
        sourceSessionId,
        chatId: ds.chatId,
        rootMessageId,
        claimantUnionId: ownerKey.slice(6),
        claimantLarkAppId: ds.larkAppId,
        claimantOpenId: caller.requestUserOpenId,
        via: 'human_turn_attach',
      });
      if (!claimResult.ok) throw new Error(claimResult.error);
      if (!request.title) {
        request.title = deriveImportWorkstreamTitle({
          sourceTitle: claimResult.source.title,
          botName: resolveSourceBotDisplayName(sourceLarkAppId),
          sessionId: sourceSessionId,
        });
      }
    }
    let authorizedSourceOwnerKey: string | undefined;
    let authorizedSourceRouteRevision: number | undefined;
    let sourceAuthorizationStillValid: (() => boolean) | undefined;
    if (string('grant')) {
      const source = await getProjectAttachmentSource(sourceLarkAppId, sourceSessionId);
      if (source) {
        const scope = {
          dataDir: config.session.dataDir, secret: loadOrCreateDispatchReportBindingSecret(config.session.dataDir),
          id: string('grant')!, sourceSessionId, sourceLarkAppId, rootMessageId,
          routeRevision: source.routeRevision, targetChatId: ds.chatId, coordinatorAppId: ds.larkAppId,
        };
        authorizedSourceOwnerKey = verifyProjectSourceGrant(scope);
        authorizedSourceRouteRevision = source.routeRevision;
        sourceAuthorizationStillValid = () => verifyProjectSourceGrant(scope) === authorizedSourceOwnerKey;
      }
      if (!authorizedSourceOwnerKey) throw new Error('source_owner_authorization_required');
    }
    if (findActiveBySessionId(params.sessionId) !== ds || ds.managedTurnOrigin?.turnId !== turn) {
      throw new Error('project_attachment_actor_unproven');
    }
    const actor = { sessionId: ds.session.sessionId, larkAppId: ds.larkAppId, chatId: ds.chatId,
      scope: 'chat' as const, ownerKey, authorizedSourceOwnerKey, sourceAuthorizationStillValid, turnId: turn,
      repostOnExpired: directHuman,
      authorizationStillValid: () => findActiveBySessionId(params.sessionId) === ds
        && ds.managedTurnOrigin === admittedOrigin && ds.managedTurnOrigin?.capability === admittedCapability
        && ds.managedTurnOrigin?.turnId === turn
        && (!coordinatorOwnerStillValid || coordinatorOwnerStillValid())
        && (directHuman
          ? canOperate(ds.larkAppId, ds.chatId, caller!.requestUserOpenId!, caller!.requestUserUnionId)
          : ds.idempotentAsyncTurns?.get(turn!)?.key === asyncTurn!.key
            && (!ds.session.ownerOpenId || canHumanOperateBot(ds.larkAppId, ds.session.ownerOpenId))),
    };
    Object.assign(actor, {
      authorizedSourceSessionId: authorizedSourceOwnerKey ? sourceSessionId : undefined,
      authorizedSourceLarkAppId: authorizedSourceOwnerKey ? sourceLarkAppId : undefined,
      authorizedSourceRootMessageId: authorizedSourceOwnerKey ? rootMessageId : undefined,
      authorizedSourceRouteRevision,
    });
    let result: unknown;
    if (body.action === 'notifications') {
      const mode = readGroupCollaborationMode(config.session.dataDir, ds.chatId);
      const project = readProjectGroup(config.session.dataDir, ds.chatId);
      if (mode?.mode !== 'project' || mode.coordinatorAppId !== ds.larkAppId || project?.larkAppId !== ds.larkAppId) {
        throw new Error('project_coordinator_required');
      }
      if (body.mode !== 'ignore' && body.mode !== 'notify') throw new Error('invalid_imported_session_policy');
      result = await writeGroupCollaborationMode(config.session.dataDir, {
        chatId: ds.chatId, mode: 'project', coordinatorAppId: ds.larkAppId,
        workerAppIds: mode.workerAppIds, autoEnrollWorkers: mode.autoEnrollWorkers,
        importedSessionPolicy: body.mode,
      }, () => {
        if (!actor.authorizationStillValid()) {
          throw new Error('project_attachment_actor_unproven');
        }
        const current = readGroupCollaborationMode(config.session.dataDir, ds.chatId);
        if (current?.mode !== 'project' || current.coordinatorAppId !== ds.larkAppId) {
          throw new Error('project_coordinator_required');
        }
        const currentProject = readProjectGroup(config.session.dataDir, ds.chatId);
        if (JSON.stringify(current) !== JSON.stringify(mode)
          || currentProject?.createdAt !== project.createdAt
          || currentProject.larkAppId !== project.larkAppId
          || currentProject.coordinatorSessionId !== project.coordinatorSessionId) {
          throw new Error('project_configuration_changed');
        }
      });
    }
    else if (body.action === 'inspect') result = await projectWorkstreamAttachments.inspect(actor, request);
    else if (body.action === 'confirm') {
      result = await publishOrRefreshProjectImportCard({
        coordinatorAppId: ds.larkAppId,
        chatId: ds.chatId,
        rootMessageId,
        sourceSessionId,
        sourceLarkAppId,
        proposedTitle: request.title,
        proposedPurpose: request.purpose,
        forceRefresh: true,
      });
    }
    else if (body.action === 'attach') {
      const attachResult = await projectWorkstreamAttachments.attach(actor, request);
      result = attachResult;
      if (attachResult.registered) {
        const registeredTitle = attachResult.project?.workstreams.find(item => item.dispatchRoot === rootMessageId)?.title
          ?? request.title
          ?? deriveImportWorkstreamTitle({
            botName: resolveSourceBotDisplayName(sourceLarkAppId),
            sessionId: sourceSessionId,
          });
        await settleProjectImportCardOnAttach({
          coordinatorAppId: ds.larkAppId,
          chatId: ds.chatId,
          rootMessageId,
          sourceSessionId,
          sourceLarkAppId,
          routeRevision: attachResult.attachment.routeRevision,
          workstreamTitle: registeredTitle,
          confirmedByOpenId: directHuman ? caller?.requestUserOpenId : undefined,
          registrationMode: isImportNoticeTurn ? 'coordinator_notice' : 'human_turn',
        }).catch(() => undefined);
      }
    }
    else if (body.action === 'rename') {
      const nextTitle = string('title') ?? '';
      const renameResult = await projectWorkstreamAttachments.rename(actor, { rootMessageId, title: nextTitle });
      result = renameResult;
      const renamedWorkstreams = renameResult?.project?.workstreams;
      const effectiveRenamedTitle = (Array.isArray(renamedWorkstreams)
        ? renamedWorkstreams.find(item => item.dispatchRoot === rootMessageId)?.title
        : undefined) ?? nextTitle.trim();
      if (effectiveRenamedTitle) {
        await refreshProjectImportCardOnRename({
          coordinatorAppId: ds.larkAppId,
          chatId: ds.chatId,
          rootMessageId,
          workstreamTitle: effectiveRenamedTitle,
        }).catch(() => undefined);
      }
    }
    else if (body.action === 'update') result = await projectWorkstreamAttachments.update(actor, {
      rootMessageId, status: string('status') as import('../services/project-group-store.js').ProjectWorkstreamStatus,
      content: string('content'), remaining: string('remaining'), milestone: string('milestone'),
      progress: typeof body.progress === 'number' ? body.progress : undefined, expectedRevision: request.expectedRevision,
    });
    else if (body.action === 'status') result = await projectWorkstreamAttachments.reconcile(actor, { rootMessageId: rootMessageId || undefined });
    else throw new Error('invalid_workstream_action');
    if (!actor.authorizationStillValid()) {
      throw new Error('project_attachment_actor_unproven');
    }
    if (body.action !== 'inspect' && body.action !== 'confirm' && isDispatchTaskTreeCardEnabled()) {
      await dispatchTaskTreeCards.refresh(taskTreeOrchestrator(ds)).catch(() => undefined);
    }
    return jsonRes(res, 200, { ok: true, result });
  } catch (error) {
    const detail = ipcErrorText(error);
    return workstreamErrorRes(isProjectWorkstreamForbiddenError(detail) ? 403 : 400, detail);
  }
});

ipcRoute('POST', '/api/project-workstream/coordinators', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req, 4096).catch(() => undefined);
  const project = typeof body?.chatId === 'string' ? readProjectGroup(config.session.dataDir, body.chatId) : undefined;
  const mode = project && readGroupCollaborationMode(config.session.dataDir, project.chatId);
  const ds = project && findActiveBySessionId(project.coordinatorSessionId);
  const valid = ds && project && mode?.mode === 'project' && mode.coordinatorAppId === cachedLarkAppId
    && body?.coordinatorLarkAppId === cachedLarkAppId && body.coordinatorSessionId === project.coordinatorSessionId
    && ds.larkAppId === cachedLarkAppId && ds.chatId === project.chatId && ds.scope === 'chat'
    && ds.session.status === 'active' && !ds.session.vcMeetingReceiver;
  return jsonRes(res, 200, { ok: true, coordinators: valid ? [{
    sessionId: ds.session.sessionId, larkAppId: ds.larkAppId, chatId: ds.chatId, scope: ds.scope, status: 'active',
  }] : [] });
});

type ProjectImportWireNotification = {
  id?: string;
  operationId?: string;
  projectGeneration?: string;
  coordinatorAppId?: string;
  snapshot?: import('../services/project-import-notifications.js').ProjectImportSnapshot;
};

/** Shape/identity check shared by the host-only import routes: the notification
 * must be addressed to this coordinator app and its id must be derived from the
 * snapshot's operation id, so a peer cannot point a card or turn elsewhere. */
function validProjectImportNotification(
  notification: ProjectImportWireNotification | undefined,
): notification is ProjectImportWireNotification & {
  id: string; operationId: string; projectGeneration: string; coordinatorAppId: string;
  snapshot: import('../services/project-import-notifications.js').ProjectImportSnapshot;
} {
  const snapshot = notification?.snapshot;
  return !!snapshot && !!notification?.id && !!notification.operationId
    && typeof notification.projectGeneration === 'string'
    && notification.coordinatorAppId === cachedLarkAppId
    && notification.operationId === projectImportOperationId(snapshot)
    && notification.id === createHash('sha256').update(notification.operationId).digest('hex');
}

/** Host-only: an import arrived in a project-mode group whose project is not
 * initialized yet while import notifications are on. Post (or keep) the visible
 * waiting card in the imported topic. It never creates a coordinator session,
 * never runs a model turn and never touches any session owner; the outbox keeps
 * the notification pending until a human initializes the project. */
ipcRoute('POST', '/api/project-import/awaiting-project', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req, 16 * 1024).catch(() => undefined);
  const notification = body?.notification as ProjectImportWireNotification | undefined;
  if (!validProjectImportNotification(notification)
    || notification.projectGeneration !== UNINITIALIZED_PROJECT_GENERATION) {
    return jsonRes(res, 400, { ok: false, error: 'project_import_invalid_target' });
  }
  const snapshot = notification.snapshot;
  const mode = readGroupCollaborationMode(config.session.dataDir, snapshot.chatId);
  const project = readProjectGroup(config.session.dataDir, snapshot.chatId);
  if (project) return jsonRes(res, 409, { ok: false, error: 'project_initialized' });
  if (mode?.mode !== 'project' || effectiveProjectImportPolicy(mode, undefined) !== 'notify'
    || mode.coordinatorAppId !== cachedLarkAppId || !mode.workerAppIds?.includes(snapshot.larkAppId)) {
    return jsonRes(res, 409, { ok: false, error: 'policy_disabled' });
  }
  try {
    const current = projectImportSnapshotFromSource(await getProjectAttachmentSource(snapshot.larkAppId, snapshot.sessionId));
    if (!current || !current.ordinary || current.status !== 'active' || current.chatType !== 'group'
      || current.scope !== 'thread' || JSON.stringify(current) !== JSON.stringify(snapshot)) {
      return jsonRes(res, 409, { ok: false, error: 'source_changed' });
    }
    const card = await publishOrRefreshProjectImportCard({
      coordinatorAppId: cachedLarkAppId,
      chatId: snapshot.chatId,
      rootMessageId: snapshot.rootMessageId,
      sourceSessionId: snapshot.sessionId,
      sourceLarkAppId: snapshot.larkAppId,
      sourceKindFallback: snapshot.source,
      routeRevisionFallback: snapshot.routeRevision,
    });
    return jsonRes(res, 200, { ok: true, cardPosted: card.cardPosted, status: card.status, reason: card.reason });
  } catch (error) {
    logger.warn(
      `[project-import] awaiting-project card failed chat=${snapshot.chatId} root=${snapshot.rootMessageId}: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
    return jsonRes(res, 502, { ok: false, error: 'card_publish_failed' });
  }
});

/** Host-only metadata notification. It may queue a turn but cannot mint a new
 * coordinator session or grant access to any source transcript. */
ipcRoute('POST', '/api/project-import/deliver', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req, 16 * 1024).catch(() => undefined);
  const notification = body?.notification as ProjectImportWireNotification | undefined;
  const target = body?.target as { sessionId?: string; larkAppId?: string; chatId?: string; scope?: string } | undefined;
  const key = body?.idempotencyKey;
  if (!validProjectImportNotification(notification) || !target?.sessionId
    || target.larkAppId !== cachedLarkAppId || typeof key !== 'string' || key.length > 200) {
    return jsonRes(res, 400, { ok: false, error: 'project_import_invalid_target', preDispatch: true });
  }
  const snapshot = notification.snapshot;
  const expectedKey = `project-import:${notification.id}:${createHash('sha256').update(target.sessionId).digest('hex').slice(0, 24)}`;
  if (key !== expectedKey) return jsonRes(res, 400, { ok: false, error: 'project_import_invalid_target', preDispatch: true });
  const ds = findActiveBySessionId(target.sessionId);
  const fence = () => {
    const project = readProjectGroup(config.session.dataDir, snapshot.chatId);
    const mode = readGroupCollaborationMode(config.session.dataDir, snapshot.chatId);
    if (mode?.mode !== 'project' || effectiveProjectImportPolicy(mode, project) !== 'notify'
      || mode.coordinatorAppId !== cachedLarkAppId || !mode.workerAppIds?.includes(snapshot.larkAppId)) {
      throw new Error('policy_disabled');
    }
    // A notice is only ever delivered to the human-established coordinator of
    // an initialized project. A record queued while the group was still
    // uninitialized carries the placeholder generation and is accepted by
    // whichever project a human initializes later.
    if (!project || (project.createdAt !== notification.projectGeneration
      && notification.projectGeneration !== UNINITIALIZED_PROJECT_GENERATION)) {
      throw new Error('policy_disabled');
    }
    if (!ds || findActiveBySessionId(target.sessionId!) !== ds || ds.session.status !== 'active'
      || ds.scope !== 'chat' || ds.chatId !== snapshot.chatId || ds.session.vcMeetingReceiver
      || project.coordinatorSessionId !== target.sessionId || project.larkAppId !== ds.larkAppId) {
      throw new Error('coordinator_unavailable');
    }
    // Cross-bot session-store reads are read-only and intentionally narrow.
    // Recheck the committed physical source immediately before claiming or
    // dispatching the target turn, after all peer/network awaits.
    const source = sessionStore.getSession(snapshot.sessionId);
    if (!source || source.larkAppId !== snapshot.larkAppId || source.status !== 'active'
      || source.chatId !== snapshot.chatId || source.rootMessageId !== snapshot.rootMessageId
      || source.scope !== 'thread' || (source.projectRouteRevision ?? 1) !== snapshot.routeRevision
      || source.projectImportSource !== snapshot.source || source.workflowNode || source.vcMeetingReceiver
      || source.messageListenerRun || source.deferredScheduleRun) throw new Error('source_changed');
  };
  try {
    fence();
    const current = projectImportSnapshotFromSource(await getProjectAttachmentSource(snapshot.larkAppId, snapshot.sessionId));
    if (!current || !current.ordinary || current.status !== 'active' || current.chatType !== 'group'
      || current.scope !== 'thread' || JSON.stringify(current) !== JSON.stringify(snapshot)) throw new Error('source_changed');
    fence();
  } catch (error) {
    return jsonRes(res, 409, { ok: false, error: ipcErrorText(error), preDispatch: true });
  }
  // The notice never establishes or changes any owner: the coordinator acts as
  // its own human-established session owner, so only same-owner sources can be
  // attached here; everything else waits for a human on the topic card.
  const noticeInstruction = 'An existing session arrived in this project (a host card has been posted in its topic). This is a silent metadata-only notice turn: do NOT call `botmux send` or speak in chat. In this notice turn, run `botmux project workstream inspect --root <rootMessageId> --source-app <sourceLarkAppId> --source-session <sourceSessionId>`; when the session belongs to the same project owner, run `botmux project workstream attach --root <rootMessageId> --source-app <sourceLarkAppId> --source-session <sourceSessionId> --title "<24字内具体标题>"` (if `--title` is omitted, `attach` synthesizes a concrete <=24-char title from the session summary; you may also refine it immediately via `botmux project workstream rename --root <rootMessageId> --title "<24字内新标题>"`). Both the pinned project card and the topic migration card refresh automatically. If `attach` reports `source_owner_unknown` or `source_owner_authorization_required`, leave it for the human to confirm on the topic card and do not create a new task automatically.';
  let dispatched = false;
  let preDispatchError: string | undefined;
  const turnLeaseKey = `${target.sessionId}\u0000${key}`;
  rememberActiveProjectImportDelivery(turnLeaseKey, snapshot);
  try {
    const result = await triggerSessionTurn({
      source: { type: 'ui', connectorId: 'project-import', requestId: notification.id },
      target: { kind: 'turn', botId: cachedLarkAppId, sessionId: target.sessionId },
      envelope: { format: 'project-import/v1', sourceName: '项目会话迁入', trusted: false, payload: {
        sourceSessionId: snapshot.sessionId, sourceLarkAppId: snapshot.larkAppId,
        rootMessageId: snapshot.rootMessageId, source: snapshot.source, routeRevision: snapshot.routeRevision,
      } },
      instruction: noticeInstruction,
      presentation: { thinking: 'hidden', topicMessage: null },
      options: { turnIdempotencyKey: key, asyncReturnSessionId: true },
    }, { larkAppId: cachedLarkAppId, activeSessions: getActiveSessionsRegistry()! }, {
      validateBeforeClaim: () => {
        try { fence(); } catch (error) { preDispatchError = ipcErrorText(error); throw error; }
      },
      validateBeforeDispatch: () => {
        try { fence(); } catch (error) { preDispatchError = ipcErrorText(error); throw error; }
        dispatched = true;
      },
    });
    if (!result.ok && !dispatched && preDispatchError) {
      activeProjectImportDeliveries.delete(turnLeaseKey);
      return jsonRes(res, 409, { ok: false, error: preDispatchError, preDispatch: true });
    }
    const registration = readTurnRegistration(cachedLarkAppId, target.sessionId, key);
    const commit = registration.body.inputCommitted as { state?: string } | undefined;
    const delivered = result.ok && commit?.state === 'observed';
    if (!result.ok && !delivered) {
      activeProjectImportDeliveries.delete(turnLeaseKey);
    } else {
      await publishOrRefreshProjectImportCard({
        coordinatorAppId: cachedLarkAppId,
        chatId: snapshot.chatId,
        rootMessageId: snapshot.rootMessageId,
        sourceSessionId: snapshot.sessionId,
        sourceLarkAppId: snapshot.larkAppId,
        sourceKindFallback: snapshot.source,
        routeRevisionFallback: snapshot.routeRevision,
      }).catch(err => {
        logger.warn(
          `[project-import] topic card publish failed chat=${snapshot.chatId} root=${snapshot.rootMessageId}: `
          + `${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    return jsonRes(res, 200, { ok: true, delivered, unknown: !delivered,
      notificationId: notification.id, idempotencyKey: key, targetSessionId: target.sessionId });
  } catch (error) {
    if (!dispatched) activeProjectImportDeliveries.delete(turnLeaseKey);
    return jsonRes(res, 409, { ok: false, error: ipcErrorText(error), preDispatch: !dispatched });
  }
});

/**
 * P1-12：会话血缘的根 pid——「谁有资格持有预览端口」的起点。
 *
 * worker fork 出来的进程树覆盖 pty 后端；tmux / zellij / herdr 这类后端的 CLI 是复用
 * 器服务端的子进程、不在 worker 树下，所以 worker 通过私有 IPC 上报的 cliPid（以及
 * adopt 会话接管的那个 CLI pid）必须单独作根，否则这些后端会被误判成「来路不明」。
 */
function previewOwnerPids(ds: DaemonSession): Array<number | undefined> {
  return [
    ds.worker?.pid,
    ds.localProcessAttestation?.cliPid,
    ds.session.pid,
    ds.adoptedFrom?.originalCliPid,
  ];
}

/** 当前权威代次。CAS 与 target 落盘都以它为准。 */
function previewWorkerGeneration(ds: DaemonSession): number {
  return ds.workerGeneration ?? ds.session.workerGeneration ?? 0;
}

/** Register one reachable loopback Web service for the exact calling session.
 * This is the only route that can create preview routing state. An isolated CLI
 * enters through the narrow capability aperture; a trusted host call is still
 * path/port-bound by the outer daemon HMAC. The requested host is never DNS —
 * only literal IPv4/IPv6 loopback is accepted, and the daemon connects before
 * persisting the target. */
ipcRoute('POST', '/api/sessions/:sessionId/preview', async (req, res, params) => {
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody<Record<string, unknown>>(req, 4_096);
  } catch (error) {
    return jsonRes(
      res,
      error instanceof JsonBodyTooLargeError ? 413 : 400,
      { ok: false, error: error instanceof JsonBodyTooLargeError ? 'body_too_large' : 'bad_json' },
    );
  }
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  // Riff 矩阵：远端 sandbox 的 Web 服务跑在远程主机上，daemon 这侧的 loopback 上
  // 永远不会有它的监听。明确回 `preview_unsupported`，不要让它落进
  // `preview_unreachable` 冒充「偶发故障」让 agent 反复重试。
  if (!previewBackendSupported(ds.initConfig?.backendType ?? ds.session.backendType)) {
    return jsonRes(res, 501, { ok: false, error: 'preview_unsupported' });
  }
  if (!isPreviewPort(body.port)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_port' });
  }
  if (body.host !== undefined && !isPreviewLoopbackHost(body.host)) {
    return jsonRes(res, 403, { ok: false, error: 'remote_host_forbidden' });
  }
  // P1-13：probe 是一次 await。鉴权发生在 await **之前**，而 await 期间这个会话可能
  // 已经被 close、被 refork、切了 CLI——那些路径都会推进代次并清掉 previewTarget。
  // 捕获本次请求看到的对象与代次，回填前做 CAS 复核，不一致就整条丢弃：否则一个属于
  // 上一代 CLI 的注册会被写进新一代（甚至已关闭）的会话里。
  const generationAtEntry = previewWorkerGeneration(ds);
  const workerAtEntry = ds.worker;
  // P1-3：previewTarget 自己也得进 CAS 锚点。上面那四件只覆盖「跨代次/跨生命周期」，
  // **同代次内的并发注册**不在它们的射程里：这条路由没有 per-session 串行化，agent
  // 完全可以 `botmux preview 3000 & botmux preview 4000 &`，或者在 stale 清理在途时
  // 重注册。而谁先落地由 probe 耗时决定，不是由请求先后决定——单 host 超时 750ms，
  // 不带 host 时 127.0.0.1 与 ::1 串行试，「A 慢一秒、B 快一毫秒」是常规而非极端。
  // 没有这一条，后 settle 的旧请求会无条件盖掉先落地的新值，两条 CLI 都打印
  // 「✓ Web 预览已注册」，实际生效的却是哪一个不确定。
  const previewAtEntry = ds.session.previewTarget;
  const probe = await probeSessionPreviewTarget({
    port: body.port,
    ...(isPreviewLoopbackHost(body.host) ? { host: body.host } : {}),
    ownerPids: previewOwnerPids(ds),
    workerGeneration: generationAtEntry,
  });
  if (!probe.ok) {
    if (probe.error === 'invalid_port') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_port' });
    }
    if (probe.error === 'preview_owner_unverified') {
      // fail closed：有人在监听，但证明不了是本会话的进程（血缘外、procfs 不可读、
      // 非 Linux 平台）。宁可没有预览，也不给出一条指向不明进程的代理路由。
      return jsonRes(res, 422, {
        ok: false,
        error: 'preview_owner_unverified',
        ...(probe.reason ? { reason: probe.reason } : {}),
      });
    }
    return jsonRes(res, 422, { ok: false, error: 'preview_unreachable' });
  }
  const target = probe.target;
  const current = findActiveBySessionId(params.sessionId);
  const recheck = sessionCliIpcAuth(req, current, params.sessionId, body);
  if (
    current !== ds
    || ds.session.status === 'closed'
    || previewWorkerGeneration(ds) !== generationAtEntry
    || ds.worker !== workerAtEntry
    || !recheck.ok
  ) {
    return jsonRes(res, 409, { ok: false, error: 'preview_generation_changed' });
  }
  // 引用比较即「我 await 期间有没有别人写过这个字段」：注册整体替换对象，清理写
  // undefined，两者都会改变引用。
  if (ds.session.previewTarget !== previewAtEntry) {
    return jsonRes(res, 409, { ok: false, error: 'preview_target_changed' });
  }

  const previous = ds.session.previewTarget;
  ds.session.previewTarget = target;
  try {
    sessionStore.updateSession(ds.session);
  } catch {
    ds.session.previewTarget = previous;
    return jsonRes(res, 500, { ok: false, error: 'preview_persist_failed' });
  }
  dashboardEventBus.publish({
    type: 'session.update',
    body: { sessionId: params.sessionId, patch: { previewTarget: target } },
  });
  return jsonRes(res, 200, {
    ok: true,
    preview: sessionPreviewDescriptor(params.sessionId, target),
  });
});

/**
 * P1-12/P1-13：作废一个会话的预览目标。
 *
 * 由中央 Dashboard 在**代理落地前**发现归属已变（端口换了进程持有）时调用：代理侧
 * 只有本机 procfs 的只读视角，改不了会话行，必须由持有会话的 daemon 来清字段 + 落盘
 * + 广播 `preview: null`。仅 trusted host / HMAC 可用；幂等——本来就没有目标时回 200。
 *
 * P1-3：`?expectedRegisteredAt=` 指名要作废的是哪一次注册。判定失效发生在代理进程，
 * 这条 DELETE 落地在 daemon 进程，中间隔着一次跨进程往返；那段窗口里会话完全可以合法
 * 地重注册一个新目标，无条件清空会把它一起抹掉（fail-closed 方向没错，但 agent 刚拿到
 * 的「✓ 已注册」会莫名其妙失效）。revision 不匹配时整条 no-op，回 `cleared: false`，
 * 幂等语义不变。不带参数时保持原来的无条件语义。
 */
ipcRoute('DELETE', '/api/sessions/:sessionId/preview', (req, res, params) => {
  if (!isTrustedHostIpcRequest(req) && !ipcHmacAuthorized(req)) {
    return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  }
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  const expectedRegisteredAt = new URL(req.url ?? '/', 'http://localhost')
    .searchParams.get('expectedRegisteredAt') ?? undefined;
  const cleared = clearSessionPreviewTarget(
    ds.session,
    'listener ownership changed',
    expectedRegisteredAt,
  );
  return jsonRes(res, 200, { ok: true, cleared });
});

/** Host-only daemon read API. It intentionally returns the browser-safe
 * descriptor, not the literal loopback host/port used inside daemon SSE. */
ipcRoute('GET', '/api/sessions/:sessionId/preview', (req, res, params) => {
  if (!isTrustedHostIpcRequest(req) && !ipcHmacAuthorized(req)) {
    return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  }
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  const preview = sessionPreviewDescriptor(params.sessionId, ds.session.previewTarget);
  if (!preview) return jsonRes(res, 404, { ok: false, error: 'preview_not_registered' });
  return jsonRes(res, 200, { ok: true, preview });
});

/** Session-local access key, installed with the tool entry at standard launch.
 * This selects the configured app; it is not a process/turn attestation API. */
function boundLarkToolRequest(req: IncomingMessage, sessionId: string, appId?: string, botConfig?: { larkToolBinding?: boolean }): boolean {
  const cfg = botConfig ?? (appId ? (() => { try { return getBot(appId).config; } catch { return undefined; } })() : undefined);
  if (cfg?.larkToolBinding === false) return false;
  try {
    const binding = readLarkToolBinding(larkToolBindingPath(config.session.dataDir, sessionId));
    return binding.appId === appId && binding.sessionId === sessionId
      && req.headers['x-botmux-lark-session'] === binding.accessKey;
  } catch { return false; }
}

/** The daemon-side facts the owner fallback needs about one live turn
 *  (core/lark-user-owner-fallback). Any lookup that fails answers "unknown". */
function ownerFallbackLookups(ds: DaemonSession, appId: string, turnId: string): OwnerFallbackLookups {
  return {
    scheduledTaskPerson: taskId => {
      try { return scheduledTaskPersonOf(scheduler.getScheduleAuthorityRecord(taskId, appId)); }
      catch { return 'unknown'; }
    },
    externalTrigger: turnId => isExternalTriggerTurn(turnId),
    signedRequester: async () => {
      try {
        const reply = pickTurnReplyTarget(ds.session, turnId);
        const record = await resolveDispatchUser({
          dataDir: config.session.dataDir,
          secret: loadOrCreateDispatchReportBindingSecret(config.session.dataDir),
          appId, chatId: ds.chatId, turnId,
          rootId: reply?.rootMessageId ?? (ds.scope !== 'chat' ? ds.session.rootMessageId ?? undefined : undefined),
        });
        if (!record) return { kind: 'none' };
        const resolved = await resolveTargetAppOpenId(appId, record.authority.unionId);
        return resolved.status === 'resolved' ? { kind: 'person', openId: resolved.openId } : { kind: 'unknown' };
      } catch { return { kind: 'unknown' }; }
    },
  };
}

/** Whether an owner fallback decided earlier in a request still holds against
 *  the live bot, the turn's speakers and the turn's origin. */
function ownerFallbackStillHolds(
  ds: DaemonSession | undefined,
  fallback: { openId: string; reason: OwnerFallbackReason; turnId: string } | undefined,
): boolean {
  if (!fallback) return true;
  if (!ds) return false;
  let live: BotConfig;
  try { live = getBot(ds.larkAppId).config; } catch { return false; }
  const policy = ownerFallbackPolicy(live, ds.session, getOwnerOpenId(ds.larkAppId));
  return policy.ok && policy.ownerOpenId === fallback.openId
    && ds.managedTurnOrigin?.provenanceIncomplete !== true
    && onlyOwnerSpoke(ds.managedTurnOrigin?.speakers, fallback.openId)
    && ownerFallbackOriginStillHolds(fallback.reason, fallback.turnId, ownerFallbackLookups(ds, ds.larkAppId, fallback.turnId));
}

function liveBotActorOwnerForOrigin(
  ds: DaemonSession | undefined,
  origin: DaemonSession['managedTurnOrigin'],
): VerifiedBotActorOwner | undefined {
  if (!ds || !origin) return undefined;
  try {
    const liveBot = getBot(ds.larkAppId);
    return resolveConfiguredBotOwnerActor({
      policy: liveBot.config.triggerUserAuth,
      trustedCaller: origin.trustedCaller,
      callerOpenId: origin.callerOpenId,
      speakers: origin.speakers,
      provenanceIncomplete: origin.provenanceIncomplete,
      blockedOpenIds: liveBot.resolvedBlockedUsers,
    });
  } catch {
    return undefined;
  }
}

/** Revoke every personal-identity snapshot minted under a bot-owner promotion.
 * Proven memory and the legacy single/turn files are both cleared so changing
 * the worker identity model cannot resurrect an invalidated Owner grant. */
function clearConfiguredBotOwnerTurnIdentity(sessionId: string, turnId: string): void {
  for (const model of ['proven', 'single'] as const) {
    for (const tool of TRIGGER_USER_AUTH_TOOLS) {
      clearSessionIdentity(config.session.dataDir, sessionId, tool, turnId, model);
    }
  }
}

ipcRoute('POST', '/api/sessions/:sessionId/lark-tool-identity', async (req, res, params) => {
  let body: Record<string, unknown>;
  let rawBody: Buffer;
  try {
    const parsed = await readBoundedJsonBodyWithRaw<Record<string, unknown>>(req, LARK_DOCUMENT_REQUEST_LIMIT + 1024, 5000);
    body = parsed.body;
    rawBody = parsed.raw;
  }
  catch { return jsonRes(res, 400, { ok: false, error: 'invalid_lark_tool_request' }); }
  const ds = findActiveBySessionId(params.sessionId);
  const proxyToken = req.headers[PROTECTED_LOOPBACK_ATTESTATION_HEADER];
  let proxyPeer: ReturnType<typeof verifyProtectedLoopbackProxyAttestation> = null;
  if (proxyToken !== undefined) {
    const proxyKey = ds?.protectedLoopbackProxyAttestation;
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const contentType = req.headers['content-type'];
    const sessionAccessKey = req.headers['x-botmux-lark-session'];
    proxyPeer = typeof proxyToken === 'string' && proxyKey
      && typeof contentType === 'string' && typeof sessionAccessKey === 'string'
      && ds?.workerGeneration === proxyKey.workerGeneration
      ? verifyProtectedLoopbackProxyAttestation(proxyKey.secret, proxyToken, {
          sessionId: params.sessionId,
          serviceId: 'lark-tool-identity',
          workerGeneration: proxyKey.workerGeneration,
          ...(ds.managedTurnOrigin?.turnId ? { turnId: ds.managedTurnOrigin.turnId } : {}),
          ...(ds.managedTurnOrigin?.dispatchAttempt !== undefined
            ? { dispatchAttempt: ds.managedTurnOrigin.dispatchAttempt }
            : {}),
          method: 'POST',
          path,
          headers: {
            'content-type': contentType,
            'x-botmux-lark-session': sessionAccessKey,
          },
          body: rawBody,
        })
      : null;
    if (!proxyPeer) {
      if (typeof logOriginAuthRefusal === 'function') {
        logOriginAuthRefusal(params.sessionId, 'lark_tool_identity', 'proxy_peer_unverified', ds);
      }
      return jsonRes(res, 403, { ok: false, error: 'current_execution_unverified' });
    }
  }
  let peerResolveDetail: string | undefined;
  const peer = process.platform === 'linux'
    ? (proxyPeer
      ? { ok: true as const, peer: proxyPeer }
      : await resolveLoopbackPeerProcesses({
          remoteAddress: req.socket.remoteAddress,
          remotePort: req.socket.remotePort,
          localPort: req.socket.localPort,
          onRefusal: detail => { peerResolveDetail = detail; },
        }))
    : undefined;
  const backgroundInput = peer?.ok ? { sessionDataDir: config.session.dataDir,
    sessionId: params.sessionId, peer: peer.peer } : undefined;
  const detachedScheduled = backgroundInput ? resolveRegisteredBackgroundContext(backgroundInput) : null;
  const targetLarkAppId = ds?.larkAppId ?? detachedScheduled?.larkAppId;
  const targetChatId = ds?.chatId ?? detachedScheduled?.chatId;
  const targetSessionChatId = ds?.session.chatId;
  const validHeadlessSession = !!ds?.session.headless
    && ds.session.headless.source === 'cli'
    && isHeadlessId(ds.session.headless.id)
    && headlessChatId(ds.session.headless.id) === ds.chatId;
  let botConfig: { larkToolBinding?: boolean; apiOnly?: boolean } | undefined;
  try { botConfig = targetLarkAppId ? getBot(targetLarkAppId).config : undefined; } catch { /* bot missing */ }
  if ((!ds && !detachedScheduled)
    || (ds && ds.session.status !== 'active')
    || (isHeadlessSessionChatId(targetChatId) && !validHeadlessSession)
    || botConfig?.apiOnly === true
    || (targetChatId !== undefined && !validHeadlessSession
      && sessionTransportDisabled({ chatId: targetChatId, larkAppId: targetLarkAppId }))
    || !boundLarkToolRequest(req, params.sessionId, targetLarkAppId, botConfig)) {
    return jsonRes(res, 403, { ok: false, error: 'lark_tool_session_unavailable' });
  }
  if (!body || Object.keys(body).some(key => !['mode', 'as', 'policyOnly', 'machineCredential', 'documentRequest', 'documentId'].includes(key)) || !['bot', 'user'].includes(String(body.mode))
    || body.policyOnly !== undefined && typeof body.policyOnly !== 'boolean'
    || body.machineCredential !== undefined && (body.machineCredential !== true || body.mode !== 'user' || body.policyOnly === true)
    || (body.as !== undefined && (body.mode !== 'user' || typeof body.as !== 'string'))
    || body.documentId !== undefined && (typeof body.documentId !== 'string' || !larkDocumentId(body.documentId))
    || body.documentRequest !== undefined && (body.policyOnly === true || body.machineCredential === true || body.as !== undefined)
    || body.documentRequest === undefined && rawBody.length > 4096) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_lark_tool_request' });
  }
  res.setHeader('cache-control', 'no-store');
  let bot: ReturnType<typeof getBot>['config'];
  try { bot = getBot(targetLarkAppId!).config; }
  catch { return jsonRes(res, 403, { ok: false, error: 'lark_tool_session_unavailable' }); }
  // Document delivery is a separate, attested host operation. No caller argv,
  // target person or post-create object id is accepted as creation evidence.
  const documentPolicyEnabled = larkBotDocumentDeliveryEnabled(bot);
  const documentExecutionInput = documentPolicyEnabled && ds && peer?.ok
    ? { sessionId: params.sessionId, peer: peer.peer, findSession: findActiveBySessionId, allowScheduledToolActor: true }
    : undefined;
  const documentExecution = documentExecutionInput ? attestCurrentExecutionLoopbackPeer(documentExecutionInput) : null;
  const documentTurn = ds?.managedTurnOrigin?.identityTurnId ?? documentExecution?.turnId ?? detachedScheduled?.scheduledTurnId;
  const documentOrigin = ds?.managedTurnOrigin;
  const documentDelegated = documentPolicyEnabled && documentTurn ? currentLarkToolDelegation(config.session.dataDir, params.sessionId, documentTurn) : undefined;
  const delegatedSnapshot = JSON.stringify(documentDelegated ? { targetOpenId: documentDelegated.targetOpenId,
    tools: documentDelegated.tools, denialReason: documentDelegated.denialReason } : null);
  const documentPrincipal = documentExecution?.callerOpenId;
  const documentBotPrincipal = principalIsBot({ trustedCaller: documentOrigin?.trustedCaller, principalOpenId: documentPrincipal });
  const documentPerson = documentDelegated?.targetOpenId ?? (documentBotPrincipal ? undefined : documentPrincipal)
    ?? (detachedScheduled?.runIdentity.ok ? detachedScheduled.runIdentity.openId : undefined);
  const documentCallerSnapshot = JSON.stringify(documentOrigin?.trustedCaller ?? null);
  const documentTaskId = documentPolicyEnabled ? parseScheduledTurnId(documentExecution?.turnId ?? documentTurn ?? '')
    ?? (documentOrigin?.trustedCaller?.source === 'schedule_creator' ? documentOrigin.trustedCaller.taskId : undefined) : undefined;
  let documentSchedule: ReturnType<typeof scheduler.getScheduleAuthorityRecord>;
  try { documentSchedule = documentTaskId ? scheduler.getScheduleAuthorityRecord(documentTaskId, bot.larkAppId) : undefined; } catch { /* fails closed below */ }
  const documentSchedulePerson = documentTaskId ? scheduledTaskPersonOf(documentSchedule) : undefined;
  const documentCurrent = (): boolean => {
    try {
      const liveBot = getBot(targetLarkAppId!).config;
      if (documentTaskId) {
        if (!documentSchedule || documentSchedulePerson === 'unknown' || documentSchedulePerson === 'person' && !documentPerson) return false;
        const candidate = scheduledTaskRunAs(documentSchedule.task, bot.larkAppId);
        if (candidate?.larkAppId === bot.larkAppId && candidate.openId && candidate.openId !== documentPerson) return false;
        assertScheduledAuthorityCurrent(documentSchedule, scheduler.getScheduleAuthorityRecord(documentTaskId, bot.larkAppId), {
          turnId: documentExecution?.turnId ?? documentTurn, allowCompleted: true,
        });
      }
      if (documentOrigin?.trustedCaller?.senderType === 'user' && !documentPerson) return false;
      const liveDelegated = documentTurn ? currentLarkToolDelegation(config.session.dataDir, params.sessionId, documentTurn) : undefined;
      return larkBotDocumentDeliveryEnabled(liveBot) && liveBot.apiOnly !== true && liveBot.assistantMode !== true
        && ds?.session.sandboxWithholdBotSecret !== true && detachedScheduled?.session.sandboxWithholdBotSecret !== true
        && !!documentTurn && process.platform === 'linux'
        && boundLarkToolRequest(req, params.sessionId, targetLarkAppId, liveBot)
        && (ds ? findActiveBySessionId(params.sessionId) === ds && ds.session.status === 'active'
          && ds.larkAppId === targetLarkAppId && ds.chatId === targetChatId
          && ds.session.chatId === targetSessionChatId && ds.managedTurnOrigin === documentOrigin
          && (ds.managedTurnOrigin?.identityTurnId ?? ds.managedTurnOrigin?.turnId) === documentTurn
          && !!documentExecution && !!documentExecutionInput && currentTurnPeerAttestationStable(documentExecution, documentExecutionInput)
          && (validHeadlessSession || !sessionTransportDisabled(ds))
          : !!backgroundInput && !!detachedScheduled && backgroundContextStillValid(backgroundInput, detachedScheduled)
            && !sessionTransportDisabled(detachedScheduled))
        && documentOrigin?.provenanceIncomplete !== true
        && JSON.stringify(ds?.managedTurnOrigin?.trustedCaller ?? null) === documentCallerSnapshot
        && (!liveDelegated || !liveDelegated.denialReason && !!liveDelegated.targetOpenId && liveDelegated.tools.includes('lark-cli'))
        && JSON.stringify(liveDelegated ? { targetOpenId: liveDelegated.targetOpenId,
          tools: liveDelegated.tools, denialReason: liveDelegated.denialReason } : null) === delegatedSnapshot;
    } catch { return false; }
  };
  const documentDelivery = documentCurrent();
  let documentStore: LarkDocumentDeliveryStore | undefined;
  const trackedDocument = body.documentId && documentDelivery
    ? (documentStore = new LarkDocumentDeliveryStore(config.session.dataDir)).findObject(bot.larkAppId, params.sessionId, larkDocumentId(body.documentId)!)
    : undefined;
  const documentDeadline = documentDelivery && (body.documentRequest !== undefined || body.documentId !== undefined)
    ? new LarkDocumentDeadline(body.documentRequest !== undefined ? LARK_DOCUMENT_ROUTE_TIMEOUT_MS : GRANT_ROUTE_CLIENT_TIMEOUT_MS - 1000)
    : undefined;
  if (documentDeadline) {
    const onClose = () => { if (!res.writableEnded) documentDeadline.abort(); };
    const cleanup = () => { documentDeadline.dispose(); res.removeListener('close', onClose); res.removeListener('finish', cleanup); };
    res.once('close', onClose); res.once('close', cleanup); res.once('finish', cleanup);
  }
  const documentRequestCurrent = () => !documentDeadline?.signal.aborted && documentCurrent();
  // One predicate governs policy selection, host document calls and Bot grants
  // for registered resources. A different requester retains their native user path.
  const matchesDocumentRecipient = async (record: NonNullable<typeof trackedDocument>): Promise<boolean> => {
    if (record.kind !== 'creation' || !documentRequestCurrent()) return false;
    if (documentPerson && documentPerson !== record.recipient.openId) return false;
    try {
      const recipient = await documentDeadline!.wait(() => resolveLarkDocumentRecipient({ appId: bot.larkAppId,
        brand: normalizeBrand(bot.brand), personOpenId: documentPerson, signal: documentDeadline!.signal }));
      return documentRequestCurrent() && recipient.openId === record.recipient.openId;
    } catch { return false; }
  };
  if (body.policyOnly === true) {
    const recipientMatches = trackedDocument ? await matchesDocumentRecipient(trackedDocument) : false;
    const active = documentRequestCurrent();
    return jsonRes(res, 200, { ok: true, policyOnly: true, documentDelivery: active, documentDeliveryRequired: larkBotDocumentDeliveryEnabled(bot),
      ...(active ? { documentDeliveryTurn: documentTurn } : {}),
      ...(body.documentId ? { documentIdentity: active && recipientMatches ? 'bot' : 'user' } : {}) });
  }
  if (body.documentRequest !== undefined) {
    if (!documentDelivery) return jsonRes(res, 403, { ok: false, error: 'document_delivery_unavailable' });
    const raw = body.documentRequest as LarkDocumentRequest;
    let request: LarkDocumentRequest;
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !['command', 'options', 'file'].includes(k))) throw new Error('invalid_request');
      request = { ...raw, options: Object.fromEntries(Object.entries(raw.options).sort(([a], [b]) => a.localeCompare(b))),
        requestId: documentDigest([documentTurn, raw.command, Object.fromEntries(Object.entries(raw.options).sort(([a], [b]) => a.localeCompare(b))), raw.file]) };
      validateLarkDocumentRequest(request);
    } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_lark_document_request' }); }
    documentStore ??= new LarkDocumentDeliveryStore(config.session.dataDir);
    const deadline = documentDeadline!, controller = deadline.controller;
    const current = documentRequestCurrent;
    try {
      const token = await deadline.wait(() => getBotClient(bot.larkAppId).tokenManager.getTenantAccessToken());
      if (!current() || typeof token !== 'string' || !token) throw new Error('document_delivery_policy_changed');
      const execute = (value: LarkDocumentRequest) => {
        if (!current()) throw new Error('document_delivery_policy_changed');
        return deadline.wait(() => executeHostLarkDocument(value, { appId: bot.larkAppId, brand: normalizeBrand(bot.brand), token, signal: controller.signal }));
      };
      let result: Record<string, unknown>;
      if (request.options['dry-run'] === true || request.options['dry-run'] === 'true') {
        result = await execute(request);
      } else if (request.command === 'docs +create') {
        result = await deliverLarkDocument(request, { appId: bot.larkAppId, sessionId: params.sessionId, identityTurnId: documentTurn!, isCurrent: current, signal: deadline.signal }, documentStore, {
          resolveRecipient: () => deadline.wait(() => resolveLarkDocumentRecipient({ appId: bot.larkAppId, brand: normalizeBrand(bot.brand), personOpenId: documentPerson, signal: controller.signal })),
          execute,
          verifyOwner: (id, recipient) => deadline.wait(() => verifyLarkDocumentOwner(getBotClient(bot.larkAppId), id, recipient, deadline.signal)),
          transfer: (id, recipient) => deadline.wait(() => transferLarkDocumentOwner(getBotClient(bot.larkAppId), id, recipient, deadline.signal)),
        });
      } else {
        const target = larkDocumentId(request.options.doc ?? request.options['doc-id'] ?? request.options['parent-node']);
        const record = target ? documentStore.findObject(bot.larkAppId, params.sessionId, target) : undefined;
        if (!record?.documentId) throw new Error('document_delivery_untracked_document');
        // A later session can edit the original app-scoped artifact as its
        // original verified recipient. Other actors need the ordinary native path.
        if (!await matchesDocumentRecipient(record)) throw new Error('document_delivery_recipient_mismatch');
        const normalizedTarget = { ...request, options: { ...request.options,
          ...(request.options.doc !== undefined ? { doc: record.documentId } : {}),
          ...(request.options['doc-id'] !== undefined ? { 'doc-id': record.documentId } : {}) } };
        const operationContext = { appId: bot.larkAppId, sessionId: params.sessionId, identityTurnId: documentTurn!, isCurrent: current, signal: deadline.signal };
        const finalized = await finalizeLarkDocumentDelivery(record, operationContext, documentStore, {
          verifyOwner: (id, recipient) => deadline.wait(() => verifyLarkDocumentOwner(getBotClient(bot.larkAppId), id, recipient, deadline.signal)),
          transfer: (id, recipient) => deadline.wait(() => transferLarkDocumentOwner(getBotClient(bot.larkAppId), id, recipient, deadline.signal)),
        });
        if ((finalized.document_delivery as { status?: string }).status !== 'verified') return jsonRes(res, 200, { ok: true, result: finalized });
        if (request.command === 'docs +media-upload' && !record.resources.includes(String(request.options['parent-node']))) throw new Error('document_delivery_untracked_parent_node');
        result = await executeTrackedLarkDocument(normalizedTarget, operationContext, documentStore, record, execute);
        result = { ...result, document_delivery: { ...(finalized.document_delivery as object),
          ...(result.document_delivery as object | undefined) } };
        const returnedId = nativeDocument(result)?.document_id;
        if (returnedId !== undefined && returnedId !== record.documentId) throw new Error('document_delivery_document_id_mismatch');
        if (!current()) result = { ...result, document_delivery: { status: deadline.expired ? 'timed_out' : 'policy_changed', document_id: record.documentId } };
      }
      return jsonRes(res, 200, { ok: true, result });
    } catch (error) {
      const failure = deadline.expired ? 'document_delivery_timed_out'
        : ['EACCES', 'EROFS', 'ENOSPC', 'EIO', 'ENOENT'].includes(String((error as NodeJS.ErrnoException)?.code)) ? 'document_delivery_journal_unavailable'
        : error instanceof Error ? error.message : 'document_delivery_failed';
      return jsonRes(res, 409, { ok: false, error: failure });
    } finally { deadline.dispose(); }
  }
  // A classified resource lookup can only mint Bot identity for a host-owned
  // artifact while the same exact execution and delivery policy remain valid.
  if (body.documentId !== undefined && body.mode === 'bot') {
    if (!trackedDocument || !await matchesDocumentRecipient(trackedDocument)) return jsonRes(res, documentDeadline?.expired ? 409 : 403, { ok: false, error: documentDeadline?.expired ? 'document_delivery_timed_out' : 'document_delivery_recipient_mismatch' });
  }
  // Per-person auth is on but lark-user is not among its capabilities: the machine's own lark-cli login serves `--as user`.
  if (body.mode === 'user' && larkUserNative(bot.triggerUserAuth)) {
    if (body.as !== undefined) return jsonRes(res, 403, { ok: false, error: AS_UNAVAILABLE_NATIVE });
    if (body.machineCredential === true) {
      let machineProofRefusal: string | undefined;
      const machineExecutionInput = ds && peer?.ok
        ? { sessionId: params.sessionId, peer: peer.peer, findSession: findActiveBySessionId,
          allowScheduledToolActor: true, onRefusal: (reason: string) => { machineProofRefusal = reason; } }
        : undefined;
      const machineExecution = machineExecutionInput ? attestCurrentExecutionLoopbackPeer(machineExecutionInput) : null;
      if (ds && !machineExecution) {
        if (typeof logOriginAuthRefusal === 'function') {
          const diag = describeLoopbackPeerRefusal({ peer, peerResolveDetail, proofRefusal: machineProofRefusal });
          logOriginAuthRefusal(params.sessionId, 'lark_tool_machine_user', diag.reason, ds, diag.detail);
        }
        return jsonRes(res, 403, { ok: false, error: 'current_execution_unverified' });
      }
      const identityTurnId = ds?.managedTurnOrigin?.identityTurnId;
      const headlessShape = JSON.stringify(ds?.session.headless);
      const machineTargetSessionChatId = ds?.session.chatId ?? detachedScheduled?.session.chatId;
      const machineWithheld = (cfg: typeof bot, background = detachedScheduled): boolean => cfg.assistantMode === true
        || ds?.session.sandboxWithholdBotSecret === true || background?.session.sandboxWithholdBotSecret === true
        || background?.ds?.session.sandboxWithholdBotSecret === true;
      if (machineWithheld(bot)) return jsonRes(res, 403, { ok: false, error: 'lark_tool_machine_identity_withheld' });
      let identity: Awaited<ReturnType<typeof resolveMachineLarkUserCredential>>;
      const controller = new AbortController();
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      res.once('close', onClose);
      try { identity = await resolveMachineLarkUserCredential({ signal: controller.signal }); }
      catch (error) {
        return jsonRes(res, 409, { ok: false,
          code: error instanceof MachineLarkCredentialError ? error.code : 'lark_machine_user_config_unavailable',
          error: error instanceof MachineLarkCredentialError ? error.message : '本机 lark-cli 用户登录不可用；不要申请触发者授权。' });
      }
      finally { res.removeListener('close', onClose); }
      // A refresh can await across an operator edit, session stop or transport change.
      try {
        const live = getBot(targetLarkAppId!).config;
        // Stored sessions are read as new objects. Reacquire the complete target,
        // rather than validating a job id and then using its earlier session.
        const liveBackground = !ds && backgroundInput ? resolveRegisteredBackgroundContext(backgroundInput) : null;
        const targetMatches = (candidate: Pick<DaemonSession, 'session' | 'larkAppId' | 'chatId'>): boolean =>
          candidate.larkAppId === targetLarkAppId && candidate.chatId === targetChatId
          && candidate.session.sessionId === params.sessionId && candidate.session.chatId === machineTargetSessionChatId;
        if (machineWithheld(live, liveBackground)) return jsonRes(res, 403, { ok: false, error: 'lark_tool_machine_identity_withheld' });
        const targetStillValid = ds
          ? findActiveBySessionId(params.sessionId) === ds && ds.session.status === 'active'
            && !!machineExecution && !!machineExecutionInput && currentTurnPeerAttestationStable(machineExecution, machineExecutionInput)
            && ds.managedTurnOrigin?.identityTurnId === identityTurnId
            && JSON.stringify(ds.session.headless) === headlessShape
            && ds.larkAppId === targetLarkAppId && ds.chatId === targetChatId
            && ds.session.chatId === targetSessionChatId
            && (!isHeadlessSessionChatId(ds.chatId) || validHeadlessSession)
            && (validHeadlessSession || !sessionTransportDisabled(ds))
          : !!liveBackground && liveBackground.job.id === detachedScheduled?.job.id
            && targetMatches(liveBackground) && !liveBackground.session.headless
            && (!liveBackground.ds || (targetMatches(liveBackground.ds) && !liveBackground.ds.session.headless))
            && !sessionTransportDisabled(liveBackground);
        if (!targetStillValid || live.apiOnly === true || !larkUserNative(live.triggerUserAuth)
          || !boundLarkToolRequest(req, params.sessionId, targetLarkAppId, live)) {
          return jsonRes(res, 409, { ok: false, error: 'lark_tool_machine_policy_changed' });
        }
      } catch { return jsonRes(res, 409, { ok: false, error: 'lark_tool_machine_policy_changed' }); }
      return jsonRes(res, 200, { ok: true, ...identity, mode: 'user', issuer: 'machine', credentialType: 'user_access_token' });
    }
    return jsonRes(res, 200, { ok: true, appId: bot.larkAppId, mode: 'user', native: true, ...(larkBotDocumentDeliveryEnabled(bot) ? { documentDelivery: documentCurrent(), documentDeliveryRequired: true } : {}) });
  }
  if (body.machineCredential === true) return jsonRes(res, 409, { ok: false, error: 'lark_tool_machine_policy_changed' });
  if (body.mode === 'user' && validHeadlessSession) {
    return jsonRes(res, 403, { ok: false, error: 'lark_tool_user_transport_required' });
  }
  if (body.mode === 'bot') {
    // sandboxWithholdBotSecret: the sandbox must not hold an app-identity
    // credential in any form, including the tenant token lark-cli would get here.
    // Personal-assistant mode is enforced against the LIVE bot as well: a session
    // that predates the mode froze no withhold flag and has no owner.
    const botSecretWithheld = (cfg: typeof bot): boolean => (ds
      ? ds.session.sandboxWithholdBotSecret === true
      : detachedScheduled?.session.sandboxWithholdBotSecret === true)
      || cfg.assistantMode === true;
    if (botSecretWithheld(bot)) {
      return jsonRes(res, 403, { ok: false, error: 'lark_tool_bot_identity_withheld' });
    }
    let token: unknown;
    try {
      // The app-bound SDK caches TATs and refreshes them before expiry. Resolve
      // on every invocation, rather than freezing a token for the session.
      token = documentDeadline
        ? await documentDeadline.wait(() => getBotClient(bot.larkAppId).tokenManager.getTenantAccessToken())
        : await getBotClient(bot.larkAppId).tokenManager.getTenantAccessToken();
    } catch {
      return jsonRes(res, documentDeadline?.expired ? 409 : 502, { ok: false, error: documentDeadline?.expired ? 'document_delivery_timed_out' : 'lark_tool_bot_token_unavailable' });
    }
    if (typeof token !== 'string' || !token) {
      return jsonRes(res, 502, { ok: false, error: 'lark_tool_bot_token_unavailable' });
    }
    // Token lookup may await across an assistantMode transition. The config and
    // session flags captured above are stale now: repeat the complete withholding
    // decision against the live bot before any credential enters the response.
    try { bot = getBot(targetLarkAppId!).config; }
    catch { return jsonRes(res, 403, { ok: false, error: 'lark_tool_session_unavailable' }); }
    if (botSecretWithheld(bot)) {
      return jsonRes(res, 403, { ok: false, error: 'lark_tool_bot_identity_withheld' });
    }
    const validHeadlessSessionAfterToken = !!ds?.session.headless
      && ds.session.headless.source === 'cli'
      && isHeadlessId(ds.session.headless.id)
      && headlessChatId(ds.session.headless.id) === ds.chatId;
    const stillValidSession = ds
      ? (findActiveBySessionId(params.sessionId) === ds && ds.session.status === 'active'
        && (validHeadlessSessionAfterToken || !sessionTransportDisabled(ds))
        && ds.larkAppId === bot.larkAppId)
      : (!!backgroundInput && !!detachedScheduled && backgroundContextStillValid(backgroundInput, detachedScheduled)
        && !sessionTransportDisabled({ chatId: targetChatId, larkAppId: bot.larkAppId }));
    if (!stillValidSession || !boundLarkToolRequest(req, params.sessionId, bot.larkAppId)) {
      return jsonRes(res, 403, { ok: false, error: 'lark_tool_session_unavailable' });
    }
    if (body.documentId !== undefined && (!trackedDocument || !await matchesDocumentRecipient(trackedDocument))) return jsonRes(res, documentDeadline?.expired ? 409 : 403, { ok: false, error: documentDeadline?.expired ? 'document_delivery_timed_out' : 'document_delivery_recipient_mismatch' });
    return jsonRes(res, 200, {
      ok: true, appId: bot.larkAppId, mode: 'bot', credentialType: 'tenant_access_token', credential: token,
      ...(larkBotDocumentDeliveryEnabled(bot) ? { documentDelivery: documentCurrent(), documentDeliveryRequired: true } : {}),
    });
  }
  let peerProofRefusal: string | undefined;
  const executionInput = (ds && peer?.ok)
    ? { sessionId: params.sessionId, peer: peer.peer, findSession: findActiveBySessionId,
      // This route is the narrow consumer of an ownerless schedule child's
      // exact-turn tool actor. Workflow/current-execution callers do not set
      // this option and therefore remain callerless.
      allowScheduledToolActor: true,
      onRefusal: (reason: string) => { peerProofRefusal = reason; } } : undefined;
  const execution = executionInput ? attestCurrentExecutionLoopbackPeer(executionInput) : undefined;
  const liveOrigin = (ds && (process.platform !== 'linux' || execution)) ? ds.managedTurnOrigin : undefined;
  const detachedForUser = !liveOrigin?.turnId ? detachedScheduled : null;
  if (detachedForUser?.runIdentity.ok) {
    noteSenderUnionId(detachedForUser.larkAppId, detachedForUser.runIdentity.openId, detachedForUser.runIdentity.unionId);
  }
  const scheduledToolActor = liveOrigin?.turnId
    ? ds?.scheduledToolActors?.get(liveOrigin.turnId)
    : undefined;
  // turnCaller is the human turn principal used by BOTMUX_AS; baseSender also
  // covers an ownerless scheduled child's bound tool actor (#3487).
  const turnCaller = liveOrigin?.callerOpenId
    ?? (detachedForUser?.runIdentity.ok ? detachedForUser.runIdentity.openId : undefined);
  const baseSender = liveOrigin?.callerOpenId
    ?? execution?.callerOpenId
    ?? scheduledToolActor?.openId
    ?? (detachedForUser?.runIdentity.ok ? detachedForUser.runIdentity.openId : undefined);
  // Non-Linux bound-tool sessions have no kernel peer attestation. Their
  // session access key already gates this route, so freeze the daemon-owned
  // exact-turn map entry and compare it again after every await.
  const usesBoundScheduledToolActor = !liveOrigin?.callerOpenId
    && !execution?.callerOpenId
    && scheduledToolActor !== undefined;
  const turnId = liveOrigin?.turnId ?? detachedForUser?.scheduledTurnId;
  if (!turnId) {
    const peerUnverified = process.platform === 'linux' && !!ds?.managedTurnOrigin?.turnId && !execution;
    if (typeof logOriginAuthRefusal === 'function') {
      if (peerUnverified) {
        const diag = describeLoopbackPeerRefusal({ peer, peerResolveDetail, proofRefusal: peerProofRefusal });
        logOriginAuthRefusal(params.sessionId, 'lark_tool_user', diag.reason, ds, diag.detail);
      } else {
        logOriginAuthRefusal(params.sessionId, 'lark_tool_user', 'no_live_origin', ds);
      }
    }
    return jsonRes(res, 403, {
      ok: false,
      error: peerUnverified
        ? 'current_execution_unverified'
        : 'No current requesting user; --as user requires their authorization',
    });
  }
  const identityTurnId = liveOrigin?.identityTurnId;
  // Under the owner fallback an owner-actor trigger is one more turn nobody
  // started: it acts as the owner it names (core/lark-user-owner-fallback).
  const ownerOpenId = getOwnerOpenId(bot.larkAppId);
  const ownerActorFallback = !!liveOrigin && ownerActorTurnFallsBack({
    bot, session: ds?.session, ownerOpenId, turnId: identityTurnId ?? turnId,
    principalOpenId: turnCaller, speakers: liveOrigin.speakers,
    provenanceIncomplete: liveOrigin.provenanceIncomplete,
  });
  if (!allowsPersonalIdentityForTurn(identityTurnId ?? turnId, bot.triggerUserAuth) && !ownerActorFallback) {
    return jsonRes(res, 403, { ok: false, error: 'unattended_turn' });
  }
  if (process.platform === 'linux' && !execution && !detachedForUser) {
    return jsonRes(res, 403, { ok: false, error: 'current_execution_unverified' });
  }
  const delegated = detachedForUser ? undefined
    : currentLarkToolDelegation(config.session.dataDir, params.sessionId, identityTurnId ?? turnId);
  const delegatedError = (reason: string) => `Delegated lark-cli execution refused: ${reason}. Report with botmux report --dispatch-root ${delegated!.dispatchRoot}; do not ask a bot to log in.`;
  if (delegated && (delegated.denialReason || !delegated.targetOpenId || !delegated.tools.includes('lark-cli')
    || !triggerUserAuthApplies(bot.triggerUserAuth, 'lark-cli'))) {
    return jsonRes(res, 403, { ok: false, error: delegatedError(delegated.denialReason ?? 'target user/tool access unavailable') });
  }
  // Without `BOTMUX_AS` the call runs as the turn principal; the speakers of the turn only validate a named one.
  const governedForAs = governedSpeakers({
    policy: bot.triggerUserAuth, tool: 'lark-cli', sessionDataDir: config.session.dataDir, sessionId: params.sessionId, origin: liveOrigin,
  });
  const choice = chooseTurnSpeaker(turnCaller ? { openId: turnCaller, turnId: identityTurnId ?? turnId } : undefined, governedForAs, body.as);
  if (!choice.ok) {
    return jsonRes(res, 403, { ok: false, error: governedForAs
      ? 'BOTMUX_AS names nobody who spoke in this turn; run the command without it to act as the person who started the turn'
      : 'BOTMUX_AS cannot name anyone in this turn (this bot does not allow running a command for another speaker, or the turn is unattended or delegated); run the command without BOTMUX_AS' });
  }
  // The turn's own principal (a person, a bot, or nobody) before any fallback.
  const turnPrincipal = choice.speaker?.openId ?? baseSender;
  // A bound bot turn whose caller matched canonical `botActorOwnerBindings`
  // acts as that verified human owner when explicitly opted in via
  // `triggerUserAuth.allowBotActorOwner`.
  const fallbackTurnId = identityTurnId ?? turnId;
  const botActorOwner = !detachedForUser && !delegated && body.as === undefined
    ? liveBotActorOwnerForOrigin(ds, liveOrigin)
    : undefined;
  if (botActorOwner) {
    logger.info(botActorOwnerAuditLine({
      route: 'lark-tool-identity', appId: bot.larkAppId, sessionId: params.sessionId,
      turnId: fallbackTurnId, owner: botActorOwner,
    }));
  }
  // A turn nobody started (a script, a webhook, a schedule without a creator,
  // a bot dispatch the owner signed) acts as the bot owner; a turn with a
  // person keeps that person (core/lark-user-owner-fallback).
  let ownerFallback: { openId: string; reason: OwnerFallbackReason; turnId: string } | undefined = !botActorOwner && ownerActorFallback && ownerOpenId
    ? { openId: ownerOpenId, reason: 'owner_actor', turnId: fallbackTurnId } : undefined;
  if (!botActorOwner && !ownerFallback && ds && liveOrigin && !detachedForUser && !delegated && body.as === undefined
    && (!turnPrincipal || principalIsBot({ trustedCaller: liveOrigin.trustedCaller, principalOpenId: turnPrincipal }))) {
    const decision = await decideOwnerFallback({
      bot, session: ds.session, ownerOpenId,
      turn: { turnId: fallbackTurnId, trustedCaller: liveOrigin.trustedCaller, principalOpenId: turnPrincipal,
        speakers: liveOrigin.speakers, delegated: false, provenanceIncomplete: liveOrigin.provenanceIncomplete },
      lookups: ownerFallbackLookups(ds, bot.larkAppId, fallbackTurnId),
    });
    if (decision.use === 'owner') {
      ownerFallback = { openId: decision.openId, reason: decision.reason, turnId: fallbackTurnId };
    } else if (decision.use === 'none') {
      // Strict-mode switch/policy refusals deliberately keep their legacy quiet
      // path. Every refusal that actually considered the fallback is audited,
      // including origin_unknown, which intentionally keeps the generic text.
      const refusal = ownerFallbackRefusalText(decision.refusal);
      if (decision.refusal !== 'switch_off' && decision.refusal !== 'per_person_policy') {
        logger.info(ownerFallbackAuditLine({ appId: bot.larkAppId, sessionId: params.sessionId, turnId: fallbackTurnId, decision }));
      }
      if (refusal) return jsonRes(res, 403, { ok: false, error: refusal });
    }
  }
  const auditOwnerFallback = (result: string) => {
    if (!ownerFallback) return;
    logger.info(ownerFallbackAuditLine({
      appId: bot.larkAppId, sessionId: params.sessionId, turnId: fallbackTurnId,
      decision: { use: 'owner', openId: ownerFallback.openId, reason: ownerFallback.reason }, result,
    }));
  };
  const originSender = botActorOwner?.openId ?? ownerFallback?.openId ?? turnPrincipal;
  const sender = delegated?.targetOpenId ?? originSender;
  if (!sender) {
    if (typeof logOriginAuthRefusal === 'function') {
      logOriginAuthRefusal(params.sessionId, 'lark_tool_user', 'no_sender', ds);
    }
    return jsonRes(res, 403, { ok: false, error: 'No current requesting user; --as user requires their authorization' });
  }
  const cached = delegated ? undefined : getIdentity(bot.larkAppId, sender);
  const user = delegated ? { type: 'user' as const, openId: sender }
    : cached?.type === 'user' && ['sender', 'message_api', 'contact_api'].includes(cached.source)
      ? cached : await resolveVerifiedUserIdentity(bot.larkAppId, sender);
  if (!user || user.type !== 'user' || user.openId !== sender) {
    return jsonRes(res, 403, { ok: false, error: 'The current requesting user could not be verified' });
  }
  // runAs was admitted at trigger time, possibly long before this call. Bound
  // lark-cli bypasses publishTurnCliIdentity, so enforce that turn's live
  // permission fence here as well. Owner actors deliberately keep their old
  // static-owner semantics and never take this extra contact/allowlist path.
  const requestedRunAsTurn = isRunAsTurnId(turnId);
  const runAsTurn = requestedRunAsTurn || isRunAsTurnId(identityTurnId);
  // A runAs envelope adopted over another active turn preserves that turn's
  // caller. It is not the person named by this runAs request; never authenticate
  // such an inherited principal as a successful runAs execution.
  if (requestedRunAsTurn && identityTurnId !== undefined && identityTurnId !== turnId) {
    return jsonRes(res, 403, { ok: false, error: 'runAs turn did not preserve its requested principal; retry as an independent turn' });
  }
  let runAsUnionId: string | undefined;
  const runAsCurrentlyAllowed = (): boolean => {
    if (!runAsUnionId) return false;
    try {
      const currentBot = getBot(bot.larkAppId).config;
      return allowsPersonalIdentityForTurn(identityTurnId ?? turnId, currentBot.triggerUserAuth)
        && triggerUserAuthApplies(currentBot.triggerUserAuth, 'lark-cli')
        && canOperate(bot.larkAppId, targetChatId, sender, runAsUnionId);
    } catch { return false; }
  };
  if (runAsTurn) {
    runAsUnionId = await resolveUnionIdFromOpenId(bot.larkAppId, sender).catch(() => null) ?? undefined;
    if (!runAsCurrentlyAllowed()) {
      return jsonRes(res, 403, { ok: false, error: 'runAs person is not allowed to operate this bot in the target chat' });
    }
  }
  // The bot application's own grant first (the owner keeps its wider scopes);
  // anyone else can only get credentials through the platform, since a bot
  // app's availability range normally excludes them.
  // A follow-up authorization step must name the same person, or its entry goes to the turn's default speaker.
  const asPrefix = body.as !== undefined ? `BOTMUX_AS=${body.as} ` : '';
  const larkPolicy = boundLarkPlatformPolicy(bot);
  const resolved = await resolveBoundLarkUserCredential({
    bot, openId: sender, sessionId: params.sessionId, turnId, delegated: !!delegated,
    ...(delegated ? { unionId: delegated.unionId } : {}),
    botAppToken: openId => resolveUserToken(bot.larkAppId, bot.larkAppSecret, normalizeBrand(bot.brand), openId, undefined, bot.openApiBaseUrl),
  });
  const stableAfterAwait = () => liveOrigin?.turnId
    ? (!!ds && findActiveBySessionId(params.sessionId) === ds && ds.session.status === 'active'
      && (!execution || currentTurnPeerAttestationStable(execution, executionInput!))
      && ds.managedTurnOrigin?.turnId === turnId
      && (usesBoundScheduledToolActor
        ? ds.scheduledToolActors?.get(turnId)?.openId === scheduledToolActor.openId
          && ds.scheduledToolActors?.get(turnId)?.unionId === scheduledToolActor.unionId
        // A human turn (including a BOTMUX_AS switch, which only rewrites the chosen
        // speaker) stays anchored to its original principal turnCaller; an
        // execution-only bound call keeps comparing the turn's own principal
        // (before any owner fallback, which is re-checked separately).
        : (ds.managedTurnOrigin?.callerOpenId ?? execution?.callerOpenId)
          === (liveOrigin?.callerOpenId ? turnCaller : turnPrincipal))
      && ds.managedTurnOrigin?.identityTurnId === identityTurnId)
    : (!!backgroundInput && !!detachedForUser && backgroundContextStillValid(backgroundInput, detachedForUser));
  // Caller/turn stability does not imply that the original transport still
  // exists. Unlike bot credentials, personal credentials must never enter a
  // headless session, including one created while the provider was awaited.
  const userTargetStillValid = () => {
    try {
      const liveBot = getBot(targetLarkAppId!).config;
      const targetMatches = (candidate: Pick<DaemonSession, 'session' | 'larkAppId' | 'chatId'>): boolean =>
        candidate.larkAppId === targetLarkAppId && candidate.chatId === targetChatId
        && candidate.session.sessionId === params.sessionId
        && (targetSessionChatId !== undefined
          ? candidate.session.chatId === targetSessionChatId
          // Older active sessions can lack the stored chat field. Its absence is
          // not contradictory evidence; a present, different chat still refuses.
          : candidate.session.chatId === undefined || candidate.session.chatId === targetChatId);
      const liveDs = detachedForUser ? undefined : findActiveBySessionId(params.sessionId);
      const liveDetached = detachedForUser && backgroundInput
        ? resolveRegisteredBackgroundContext(backgroundInput) : null;
      return liveBot.larkAppId === targetLarkAppId && liveBot.apiOnly !== true
        && boundLarkToolRequest(req, params.sessionId, targetLarkAppId, liveBot)
        // A request admitted as managed must not finish under a newly native or
        // capability-revoked policy. Re-evaluate both against the LIVE bot too.
        && !larkUserNative(liveBot.triggerUserAuth)
        && (!delegated || triggerUserAuthApplies(liveBot.triggerUserAuth, 'lark-cli'))
        && (detachedForUser
          ? !!liveDetached && liveDetached.job.id === detachedForUser.job.id
            && targetMatches(liveDetached) && !liveDetached.session.headless
            // A detached stored identity can remain valid while the active registry
            // is replaced. Check that live replacement too, not only the old snapshot.
            && (!liveDetached.ds || (targetMatches(liveDetached.ds) && !liveDetached.ds.session.headless))
            && !sessionTransportDisabled(liveDetached)
          : !!liveDs && liveDs.session.status === 'active' && targetMatches(liveDs)
            && !liveDs.session.headless && !sessionTransportDisabled(liveDs));
    } catch { return false; }
  };
  const requestingUserStillCurrent = () => userTargetStillValid()
    && stableAfterAwait()
    // The switch, the owner or the turn's speakers may have changed meanwhile.
    && ownerFallbackStillHolds(ds, ownerFallback)
    && (!botActorOwner || sameVerifiedBotActorOwner(liveBotActorOwnerForOrigin(ds, ds?.managedTurnOrigin), botActorOwner))
    && (!!detachedForUser || JSON.stringify(getLarkToolDelegation(config.session.dataDir, params.sessionId, identityTurnId ?? turnId)) === JSON.stringify(delegated));
  const refusalIfChanged = () => jsonRes(res, 409, { ok: false, error: 'The current requesting user changed; retry the command' });
  if (!requestingUserStillCurrent()) return refusalIfChanged();
  // The owner has not authorized this application yet: the agent asks for the
  // owner's authorization, which botmux delivers to the owner privately.
  if (ownerFallback && !resolved.ok) {
    auditOwnerFallback('owner_not_authorized');
    return jsonRes(res, 403, { ok: false, error: ownerNotAuthorizedText(bot.larkAppId, ownerFallback.reason) });
  }
  // The credential lookup may have crossed an operator edit. Re-read the live
  // policy and allowlist immediately before any credential can enter the response.
  if (runAsTurn && !runAsCurrentlyAllowed()) {
    return jsonRes(res, 403, { ok: false, error: 'runAs person is not allowed to operate this bot in the target chat' });
  }
  const larkPolicyStillCurrent = () => {
    try { return boundLarkPlatformPolicy(getBot(bot.larkAppId).config) === larkPolicy; }
    catch { return false; }
  };
  if (!larkPolicyStillCurrent()) return refusalIfChanged();
  const credentialRequestStillCurrent = () => requestingUserStillCurrent()
    && larkPolicyStillCurrent() && (!runAsTurn || runAsCurrentlyAllowed());
  // Nobody attends an unattended run: the agent gets a refusal with no personal link
  // or instruction to request scopes (when the platform could not send its card, it names
  // the generic platform credentials page), and the person gets the private notice.
  // A credential that resolves again ends the lapse, so the next one is a new notice.
  if (isUnattendedIdentityTurnId(identityTurnId ?? turnId) && triggerUserAuthApplies(bot.triggerUserAuth, 'lark-cli')) {
    const locale = localeForBot(bot.larkAppId);
    const task = unattendedTask(bot.larkAppId, params.sessionId, identityTurnId ?? turnId, locale);
    if (resolved.ok) {
      if (!delegated) clearUnattendedLapse(bot.larkAppId, task.taskId, sender, 'lark-cli');
    } else if (resolved.reason === 'platform' && !definitelyNotAuthorized(resolved.error)) {
      return jsonRes(res, 403, { ok: false, error: resolved.error });
    } else {
      // bot_app_missing also occurs with a local credential source: only the platform reason has a page to link.
      const outcome = delegated ? undefined : await noticeUnattendedLapse({
        appId: bot.larkAppId, openId: sender, locale, botConfig: bot, provider: 'lark-cli',
        url: (resolved.reason === 'platform' ? resolved.authorizeUrl : undefined) ?? null, ...task,
        isCurrent: credentialRequestStillCurrent,
        sendDirect: privateNoticeSender(bot.larkAppId, { chatId: targetChatId, chatType: ds?.chatType }, credentialRequestStillCurrent),
      });
      return jsonRes(res, 403, {
        ok: false, error: `${unattendedRefusalText(outcome, 'lark-user', locale)}\n${reasonTag('unattended')}`,
      });
    }
  }
  if (!resolved.ok && resolved.reason === 'platform') {
    const page = resolved.authorizeUrl;
    const tag = resolved.error.match(/\[reason=[a-z_]+\]/)?.[0];
    if (!delegated && ds && definitelyNotAuthorized(resolved.error)) {
      const asked = await askPlatformToAuthorize({ botConfig: bot, openId: sender,
        sessionId: params.sessionId, turnId, isCurrent: credentialRequestStillCurrent });
      if (!credentialRequestStillCurrent()) return refusalIfChanged();
      const result = asked.kind !== 'legacy' ? await platformCardOutcome(ds, asked, credentialRequestStillCurrent)
        : page ? await deliverPlatformAuthorization(ds, bot, sender, page, 'lark-cli', undefined, credentialRequestStillCurrent) : undefined;
      return jsonRes(res, 403, { ok: false, error: [result?.message, tag].filter(Boolean).join(' ') });
    }
    return jsonRes(res, 403, { ok: false, error: resolved.error });
  }
  if (!resolved.ok) return jsonRes(res, 403, { ok: false, error: delegated
    ? `The original user's authorization for ${bot.larkAppId} is missing. Run botmux auth request --scope "<required scopes>" --json and send the link to that human, then retry with --as user. Do not ask the dispatch bot to authorize.`
    : `Application ${bot.larkAppId} needs this user's authorization. Run ${asPrefix}botmux auth request --scope "<required scopes>" --json${asPrefix ? ` and ${asPrefix}botmux auth wait` : ', or send /login in this conversation'}, then retry with --as user.` });
  auditOwnerFallback('granted');
  return jsonRes(res, 200, {
    ok: true, appId: resolved.appId, mode: 'user', credentialType: 'user_access_token', credential: resolved.credential,
    ...(resolved.issuer ? { issuer: resolved.issuer } : {}),
    ...(ownerFallback ? { actingAs: 'owner' } : {}),
  });
});

/**
 * `auth wait` 的失败详情。目前只有 `authorization_scope_missing` 有：点名缺了哪几项 scope，
 * 查得到应用新版本卡在企业审核时一并说明——光一个错误码会让 agent 猜原因（实测猜成
 * 「默认 scope 里混了应用身份专属权限」）。错误码本身不变，调用方的判定逻辑不受影响。
 */
export function authorizationFailureDetails(
  result: Extract<UserAuthorizationPollResult, { status: 'failed' }>,
  locale: Locale,
): { missingScopes?: string[]; appVersionReview?: { state: AppVersionReviewLookup['state']; version?: string }; message?: string } {
  if (!result.missingScopes?.length) return {};
  const review = result.appVersionReview;
  return {
    missingScopes: result.missingScopes,
    // 只透出状态与版本号；查不到时的内部原因（接口错误码等）只进日志。
    ...(review ? {
      appVersionReview: { state: review.state, ...(review.state !== 'unknown' && review.version ? { version: review.version } : {}) },
    } : {}),
    message: describeMissingUserScopes(result.missingScopes, review, locale),
  };
}

// Pending auth-request registry (session-scoped singleton) lives in
// session-auth-requests.js so terminal identity GC can read it too.

// The daemon owns device-grant completion. Ending an Agent turn must not abandon
// a link already sent to its verified user. This never dispatches a new turn or
// injects credentials: those actions still require a fresh current-actor proof.
function trackSessionAuthorization(
  requestId: string,
  entry: Omit<NonNullable<ReturnType<typeof sessionAuthRequests.get>>, 'status' | 'expiresAt' | 'poll' | 'dispose'>,
): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const request = {
    ...entry,
    status: 'pending' as 'pending' | 'ready' | 'failed',
    expiresAt: Date.now() + entry.authorization.expiresIn * 1_000,
    poll: async () => {
      const result = await entry.authorization.poll();
      request.status = result.status;
      return result;
    },
    dispose: () => { disposed = true; clearTimeout(timer); clearTimeout(expiry); },
  };
  const tick = async () => {
    if (disposed) return;
    if (!entry.isValid()) {
      request.dispose();
      sessionAuthRequests.delete(requestId);
      return;
    }
    try { await request.poll(); }
    catch { request.status = 'failed'; }
    if (!disposed && request.status === 'pending') timer = setTimeout(tick, 2_000).unref();
  };
  const expiry = setTimeout(() => {
    request.dispose();
    sessionAuthRequests.delete(requestId);
  }, entry.authorization.expiresIn * 1_000).unref();
  sessionAuthRequests.set(requestId, request);
  timer = setTimeout(tick, 2_000).unref();
}

/**
 * `botmux auth request --provider`, sent by the bytedcli wrapper when a
 * command needs the requester's own Meego or ByteCloud login. The caller has
 * already proven it belongs to this session's live turn; the person is that
 * turn's requester, never one the CLI names. botmux sends the link to them
 * privately and answers with a message that does not carry it.
 */
async function handleProviderAuthRequest(
  res: ServerResponse, ds: DaemonSession, sessionId: string, provider: unknown, tenant: unknown, unattended?: unknown, as?: unknown,
): Promise<void> {
  if (!(AUTH_PROVIDERS.includes(provider as AuthProvider) || provider === 'lark-cli')
    || tenant !== undefined && (provider !== 'meego' || !MEEGO_TENANTS.includes(tenant as MeegoTenant))) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_auth_request' });
  }
  const cfg = getBot(ds.larkAppId).config;
  const loc = localeForBot(ds.larkAppId);
  const refuse = (error: string, reason: string) => jsonRes(res, 409, {
    ok: false, status: 'refused', error,
    message: t('provider_auth.refused', { provider: PROVIDER_LABEL[provider as AuthProvider | 'lark-cli'], reason }, loc),
  });
  const origin = ds.managedTurnOrigin;
  const originCallerOpenId = origin?.callerOpenId;
  const botActorOwner = as === undefined ? liveBotActorOwnerForOrigin(ds, origin) : undefined;
  const callerOpenId = botActorOwner?.openId ?? originCallerOpenId;
  if (!origin?.turnId || !callerOpenId || !isUsableOpenId(callerOpenId)) {
    return jsonRes(res, 403, { ok: false, error: 'current_actor_unverified' });
  }
  if (botActorOwner) {
    logger.info(botActorOwnerAuditLine({
      route: 'provider-auth-request', appId: ds.larkAppId, sessionId,
      turnId: origin.identityTurnId ?? origin.turnId, owner: botActorOwner,
    }));
  }
  const turnId = origin.identityTurnId ?? origin.turnId;
  if (!allowsPersonalIdentityForTurn(turnId, cfg.triggerUserAuth)) {
    return jsonRes(res, 403, { ok: false, error: 'unattended_turn' });
  }
  if (!capabilityOn(cfg.triggerUserAuth, provider === 'meego' ? 'meego' : provider === 'lark-cli' ? 'lark-user' : 'bytecloud')) {
    return jsonRes(res, 409, {
      ok: false, status: 'refused', error: 'native_capability',
      message: t('provider_auth.native', { provider: PROVIDER_LABEL[provider as AuthProvider | 'lark-cli'] }, loc),
    });
  }
  // The person asked is the speaker `BOTMUX_AS` names, else the turn principal.
  const governed = governedSpeakers({
    policy: cfg.triggerUserAuth, tool: provider === 'lark-cli' ? 'lark-cli' : 'bytedcli', sessionDataDir: config.session.dataDir, sessionId, origin,
  });
  const choice = chooseTurnSpeaker({ openId: callerOpenId, turnId }, governed, as);
  if (!choice.ok) return jsonRes(res, 403, { ok: false, error: governed ? 'as_not_speaker' : 'as_unavailable' });
  const openId = choice.speaker?.openId ?? callerOpenId;
  if (!isUsableOpenId(openId)) return jsonRes(res, 403, { ok: false, error: 'current_actor_unverified' });
  // A refusal from an unattended run (another person's background job) never starts anything for whoever attends the live turn.
  if (unattended === true && !isUnattendedIdentityTurnId(turnId)) {
    return refuse('unattended_turn_mismatch', 'the request came from an unattended run, but the live turn is attended');
  }
  // Nobody attends a scheduled or background run: it never starts an authorization.
  // The wrapper that refused a command may only ask for the one private notice,
  // which is answered at once.
  if (isUnattendedIdentityTurnId(turnId)) {
    if (unattended !== true) return refuse('unattended_turn', 'unattended run');
    const status = await requestUnattendedAuthorization({
      appId: ds.larkAppId, openId, locale: loc, botConfig: cfg, provider: provider as UnattendedProvider,
      ...(tenant ? { tenant: tenant as MeegoTenant } : {}),
      ...unattendedTask(ds.larkAppId, ds.session.sessionId, turnId, loc),
      sendDirect: privateNoticeSender(ds.larkAppId, ds),
      sendCard: privateCardSender(ds.larkAppId, ds),
    });
    return jsonRes(res, 200, { ok: true, provider, status, message: status === 'undelivered' || status === 'platform_undelivered'
      ? unattendedRefusalText(status, provider === 'meego' ? 'meego' : capabilityOfTool(provider as TriggerUserAuthTool), loc)
      : '' });
  }
  // A delegated turn acts for someone who is not here to approve anything.
  if (getLarkToolDelegation(config.session.dataDir, sessionId, turnId)) {
    return refuse('delegated_turn', 'delegated turn');
  }
  // On a bound host the platform works out what the person lacks and sends them its own authorization card; a local device login is only for a local source or an unbound host.
  const source = provider === 'meego' ? 'local'
    : credentialSourceOf(cfg.triggerUserAuth, provider === 'lark-cli' ? 'lark-user' : 'bytecloud');
  const platformUrl = platformAuthorizeUrl();
  const bound = source !== 'local' && !!platformUrl;
  // The delivery helper can include a platform link for another capability.
  const platformHost = !!platformUrl && (['lark-user', 'bytecloud'] as const).some(capability =>
    capabilityOn(cfg.triggerUserAuth, capability) && credentialSourceOf(cfg.triggerUserAuth, capability) !== 'local');
  const publishedTurnId = choice.speaker?.turnId ?? turnId;
  const published = platformHost && identityStorageModelForDaemonSession(ds) === 'proven'
    ? (tool: TriggerUserAuthTool) => recallProvenIdentityContent(config.session.dataDir, sessionId, publishedTurnId, tool)
    : undefined;
  // A platform that predates machine consent will never issue ByteCloud to this person (not a teammate of the owner, or refused for this machine).
  if (bound && provider === 'bytedcli' && hasReason(published?.('bytedcli'), PLATFORM_WILL_NOT_ISSUE_REASONS)) {
    return jsonRes(res, 409, {
      ok: false, status: 'refused', error: 'platform_denied', message: t('provider_auth.platform_team_required', undefined, loc),
    });
  }
  if (provider === 'lark-cli' && !bound) return jsonRes(res, 400, { ok: false, error: 'invalid_auth_request' });
  if (provider === 'bytedcli' && source === 'platform' && !bound) {
    return refuse('platform_credentials', 'ByteCloud identity comes from the platform and this host is not bound to it');
  }
  const worker = ds.worker;
  const generation = ds.workerGeneration;
  const { turnId: executionTurnId, capability, dispatchAttempt } = origin;
  const dataDir = config.session.dataDir;
  const currentPolicy = () => getBot(ds.larkAppId).config.triggerUserAuth;
  const botActorOwnerExecutionStillCurrent = () => {
    if (!botActorOwner) return true;
    const live = ds.managedTurnOrigin;
    return findActiveBySessionId(sessionId) === ds && ds.session.status === 'active' && ds.worker === worker
      && !!worker && !worker.killed && worker.connected !== false && ds.workerGeneration === generation
      && !!live && live.turnId === executionTurnId && (live.identityTurnId ?? live.turnId) === turnId
      && live.capability === capability && live.dispatchAttempt === dispatchAttempt
      && live.callerOpenId === originCallerOpenId
      && !getLarkToolDelegation(dataDir, sessionId, turnId)
      && sameVerifiedBotActorOwner(liveBotActorOwnerForOrigin(ds, live), botActorOwner);
  };
  if (bound) {
    const executionStillCurrent = () => {
      const live = ds.managedTurnOrigin;
      if (findActiveBySessionId(sessionId) !== ds || ds.session.status !== 'active' || ds.worker !== worker
        || !worker || worker.killed || worker.connected === false || ds.workerGeneration !== generation
        || !live || live.turnId !== executionTurnId || (live.identityTurnId ?? live.turnId) !== turnId
        || live.capability !== capability || live.dispatchAttempt !== dispatchAttempt || live.callerOpenId !== originCallerOpenId
        || (!!botActorOwner && (!!getLarkToolDelegation(dataDir, sessionId, turnId)
          || !sameVerifiedBotActorOwner(liveBotActorOwnerForOrigin(ds, live), botActorOwner)))
        || identityStorageModelForDaemonSession(ds) !== 'proven') return false;
      if (as === undefined) return true;
      try {
        return governedSpeakers({ policy: currentPolicy(), tool: provider === 'lark-cli' ? 'lark-cli' : 'bytedcli',
          sessionDataDir: dataDir, sessionId, origin: live })
          ?.some(speaker => speaker.openId === openId && speaker.turnId === publishedTurnId) ?? false;
      } catch { return false; }
    };
    const routeDeadline = Date.now() + PROVIDER_AUTH_REQUEST_ROUTE_BUDGET_MS;
    const grantDeadline = Math.min(routeDeadline, Date.now() + GRANT_WAIT_CAP_MS);
    const larkRefresh = { sessionDataDir: dataDir, sessionId, turnId: publishedTurnId, speakerOpenId: openId,
      currentPolicy, executionStillCurrent };
    const larkAuthorization = provider === 'lark-cli' ? platformLarkAuthorization(larkRefresh) : undefined;
    const larkAuthorizationFence = larkAuthorization?.stillAllowed;
    const refuseStaleLarkAuthorization = () => jsonRes(res, 403, { ok: false, error: 'current_actor_unverified' });
    const refreshBytedcli = ({ afterPlatformReady = false } = {}) => {
      // A ready answer authorizes one immediate re-ask, past the previous
      // refusal's cooldown. It gets its own grant window, bounded by this
      // request's overall route budget so the CLI can still receive an answer.
      const deadline = afterPlatformReady ? Math.min(routeDeadline, Date.now() + GRANT_WAIT_CAP_MS) : grantDeadline;
      return refreshExpiredPlatformBytedcli({
        sessionDataDir: dataDir, sessionId, turnId: publishedTurnId, speakerOpenId: openId,
        currentPolicy, executionStillCurrent, waitMs: deadline - Date.now(), force: afterPlatformReady,
      });
    };
    const renewalUnavailable = (superseded: boolean) => jsonRes(res, 200, { ok: true, provider, status: 'unavailable',
      message: t(superseded ? 'provider_auth.ready_bytedcli_superseded' : 'provider_auth.ready_bytedcli_unavailable', undefined, loc) });
    const renewalDenied = () => jsonRes(res, 409, { ok: false, status: 'refused', error: 'platform_denied',
      message: t('provider_auth.platform_team_required', undefined, loc) });
    const bindingKey = provider === 'bytedcli' && published ? activePlatformCredentialBindingKey() : undefined;
    const authEpoch = provider === 'bytedcli' && published ? readCliAuthEpoch(openId) : undefined;
    const publishedBytedcliSnapshot = () => recallProvenIdentitySnapshot(dataDir, sessionId, publishedTurnId, 'bytedcli');
    const originalSnapshot = provider === 'bytedcli' && published ? publishedBytedcliSnapshot() : undefined;
    const canRequestRenewalAuthorization = () => {
      try {
        if (!executionStillCurrent() || activePlatformCredentialBindingKey() !== bindingKey
          || readCliAuthEpoch(openId) !== authEpoch || publishedBytedcliSnapshot() !== originalSnapshot) return false;
        const policy = currentPolicy();
        return capabilityOn(policy, 'bytecloud') && credentialSourceOf(policy, 'bytecloud') !== 'local'
          && !getLarkToolDelegation(dataDir, sessionId, turnId);
      } catch { return false; }
    };
    let needsRenewalAuthorization = false;
    if (provider === 'bytedcli' && published?.('bytedcli')?.includes("BOTMUX_IDENTITY_MODE='user'")) {
      const renewed = await refreshBytedcli();
      if (!executionStillCurrent()) return renewalUnavailable(true);
      if (renewed === 'ready' || renewed === 'untracked') {
        return jsonRes(res, 200, { ok: true, provider, status: 'ready', message: t('provider_auth.ready_bytedcli_already', undefined, loc) });
      }
      if (renewed === 'denied') return renewalDenied();
      if (renewed !== 'not_authorized' && renewed !== 'consent_missing') return renewalUnavailable(renewed === 'superseded');
      needsRenewalAuthorization = true;
    }
    const asked = await askPlatformToAuthorize({ botConfig: cfg, openId, sessionId, turnId,
      ...(needsRenewalAuthorization ? { stillAllowed: canRequestRenewalAuthorization } : larkAuthorization),
    });
    if (needsRenewalAuthorization && !canRequestRenewalAuthorization()) return renewalUnavailable(true);
    if (larkAuthorizationFence?.() === false) return refuseStaleLarkAuthorization();
    if (asked.kind === 'legacy') {
      const delivered = await deliverPlatformAuthorization(ds, cfg, openId, platformUrl,
        provider as AuthProvider | 'lark-cli', published, larkAuthorizationFence);
      return jsonRes(res, 200, { ok: true, provider, ...delivered });
    }
    if (asked.kind === 'ready') {
      // The platform holds everything the person needs: take it up now so the retried command finds it.
      await retryTransientTurnIdentity({
        sessionDataDir: config.session.dataDir, sessionId, turnId: publishedTurnId, tool: provider as TriggerUserAuthTool,
        force: true, currentPolicy: () => getBot(ds.larkAppId).config.triggerUserAuth,
      });
      // The card endpoint reports authorization, while readiness also requires
      // a usable JWT in this turn, including if the recovery just published it.
      if (provider === 'bytedcli' && published?.('bytedcli')?.includes("BOTMUX_IDENTITY_MODE='user'")) {
        const renewed = await refreshBytedcli({ afterPlatformReady: true });
        if (!executionStillCurrent()) return renewalUnavailable(true);
        if (renewed === 'denied') return renewalDenied();
        if (renewed !== 'ready' && renewed !== 'untracked') return renewalUnavailable(renewed === 'superseded');
      }
      if (provider === 'lark-cli' && published?.('lark-cli')?.includes("BOTMUX_IDENTITY_MODE='user'")) {
        const renewed = await refreshPlatformLarkGrant({ ...larkRefresh,
          waitMs: Math.min(routeDeadline - Date.now(), GRANT_WAIT_CAP_MS), force: true });
        if (renewed === 'superseded' || larkAuthorizationFence?.() === false) return refuseStaleLarkAuthorization();
        if (renewed === 'denied') return renewalDenied();
        if (renewed !== 'ready' && renewed !== 'untracked') return jsonRes(res, 200, { ok: true, provider, status: 'unavailable',
          message: t('trigger_user_auth.denied_platform_unavailable_retryable',
            { tool: provider, provider: t('trigger_user_auth.provider_lark', undefined, loc) }, loc) });
      }
      const effective = recallProvenIdentityContent(config.session.dataDir, sessionId, publishedTurnId, provider as TriggerUserAuthTool)
        ?.includes("BOTMUX_IDENTITY_MODE='user'");
      return jsonRes(res, 200, { ok: true, provider, status: 'ready',
        message: t(effective ? 'provider_auth.platform_ready_now' : 'provider_auth.platform_ready', undefined, loc) });
    }
    return jsonRes(res, 200, { ok: true, provider, ...await platformCardOutcome(ds, asked, larkAuthorizationFence) });
  }
  const localBytecloudPolicyCurrent = provider === 'bytedcli' ? () => {
    try {
      const live = currentPolicy();
      return botActorOwnerExecutionStillCurrent()
        && capabilityOn(live, 'bytecloud') && credentialSourceOf(live, 'bytecloud') === source
        && (source === 'local' || !platformAuthorizeUrl());
    } catch { return false; }
  } : undefined;
  // The continuation is admitted as the turn principal, so only their own
  // authorization resumes the turn. A promoted botActorOwner turn is excluded:
  // its recorded turn caller is the source bot, which the continuation core
  // cannot resolve as a human caller (no_human_caller); #4822 keeps the
  // authorize-then-manual-retry semantics for that identity shape.
  const autoContinue = provider === 'meego' && openId === callerOpenId && !botActorOwner;
  // Freeze the human-activity baseline and the request window BEFORE the async
  // login/delivery await: a steer arriving inside it must supersede the wait,
  // and a completion event firing before registration must be reconciled.
  const humanAtBaseline = ds.lastHumanMessageAt;
  const authRequestStartedAt = Date.now();
  // The verified botActorOwner promotion and the credential route must stay
  // current across the async auth request; a stale authority fails closed.
  const providerAuthorizationStillCurrent = () => botActorOwnerExecutionStillCurrent()
    && localBytecloudPolicyCurrent?.() !== false;
  const supersededMeegoRequest = () => ({ state: 'unavailable' as const, detail: 'authorization context changed' });
  const result = await requestProviderAuth({
    provider: provider as AuthProvider, openId, locale: loc, chatId: ds.chatId,
    ...(tenant ? { tenant: tenant as MeegoTenant } : {}),
    autoContinue,
  }, {
    requestMeegoLogin: async (person, meegoTenant) => {
      // Cancellation before the provider call avoids creating a fresh private
      // challenge after the promoted owner has already lost this authority.
      if (!providerAuthorizationStillCurrent()) return supersededMeegoRequest();
      const request = await requestMeegoLogin(person, meegoTenant, ds.larkAppId);
      return providerAuthorizationStillCurrent() ? request : supersededMeegoRequest();
    },
    meegoLinkDelivered: confirmMeegoLoginLinkDelivery,
    sharedLoginConsent: {
      granted: () => sharedLoginConsented(ds.larkAppId, openId),
      declined: () => sharedLoginDeclined(ds.larkAppId, openId),
      offer: sharedLoginConsentOffer(ds, openId, provider as AuthProvider, tenant as MeegoTenant | undefined),
    },
    bytedcliAuthorized: async person => {
      const pending = pendingBytedcliChallenge(person);
      if (pending && (await completeBytedcliLogin(person, pending)).state === 'authorized') return true;
      if (localBytecloudPolicyCurrent?.() === false) return 'unknown';
      const { state } = await describeBytedcliAuth(person);
      return state === 'unknown' ? 'unknown' : state === 'authorized';
    },
    startBytedcliLogin,
    adoptBytedcliForTurn: person => adoptLocalBytedcliAuthorization({
      sessionDataDir: config.session.dataDir, sessionId, turnId: publishedTurnId,
      botConfig: cfg, senderOpenId: person,
      // adoption checks this reader again after its async mint, immediately
      // before writing; an invalidated promotion becomes `superseded` there.
      currentPolicy: () => providerAuthorizationStillCurrent() ? currentPolicy() : undefined,
    }),
    deliver: (content, command) => authLinkDeliverer(ds, localBytecloudPolicyCurrent ? getBot(ds.larkAppId).config : cfg, openId,
      provider as AuthProvider, published, providerAuthorizationStillCurrent)(content, command),
    isCurrent: providerAuthorizationStillCurrent,
  });
  if (!providerAuthorizationStillCurrent()) {
    return refuse('auth_policy_changed', provider === 'bytedcli'
      ? 'the ByteCloud credential route changed; retry under the current policy'
      : 'the current owner or turn changed; retry under the current policy');
  }
  // The auto-continue instruction is composed into the RESPONSE object only;
  // `result` may be a shared in-flight outcome object from the provider dedup
  // layer, so mutating `result.message` would bleed the text into concurrent
  // requests (including a non-arming BOTMUX_AS caller).
  let autoContinueMessage: string | undefined;
  if (autoContinue && (result.status === 'delivered' || result.status === 'pending')) {
    const armed = meegoAuthorizationContinuation.register(ds, {
      openId,
      tenant: tenant as MeegoTenant | undefined,
      turnId: origin.turnId,
      humanAt: humanAtBaseline,
      since: authRequestStartedAt,
      channel: result.continuationChannel === 'shared-consent-click' ? 'shared-consent-click' : 'meego-login-event',
    });
    // If a newer human input landed during the request window the wait is not
    // armed; do not tell the agent the turn continues by itself.
    if (armed) {
      autoContinueMessage = `${result.message}\n${t('provider_auth.meego_auto_continue', undefined, loc)}`;
    }
  }
  return jsonRes(res, 200, {
    ok: true,
    provider,
    ...result,
    ...(autoContinueMessage ? { message: autoContinueMessage } : {}),
  });
}

type PublishedIdentity = ((tool: TriggerUserAuthTool) => string | undefined) | undefined;

/** Only the broker's frozen attended actor can request this notification. */
async function requestBrokerActorAuthorization(
  {authority,signal}: Pick<import('./bytedcli-executor.js').BytedcliExecutionRequest,'authority'|'signal'>,
): Promise<{status:import('./provider-auth-request.js').ProviderAuthStatus}> {
  const ds = findActiveBySessionId(authority.sessionId);
  const openId = authority.personalAuthOpenId;
  if (!ds || ds.larkAppId !== authority.botAppId || !openId) return {status:'unavailable'};
  return requestBytedcliActorAuthorization(authority,signal,{
    botConfig:()=>getBot(ds.larkAppId).config,
    bindingKey:activePlatformCredentialBindingKey,platformPage:platformAuthorizeUrl,
    locale:localeForBot(ds.larkAppId),chatId:ds.chatId,
    local:{
      bytedcliAuthorized:async person=>{
        const pending=pendingBytedcliChallenge(person);
        if (pending && (await completeBytedcliLogin(person,pending)).state === 'authorized') return true;
        const {state}=await describeBytedcliAuth(person);
        return state === 'unknown' ? 'unknown' : state === 'authorized';
      },startBytedcliLogin,
    },
    deliver:(text,command,isCurrent)=>authLinkDeliverer(ds,getBot(ds.larkAppId).config,openId,'bytedcli',undefined,isCurrent,true)(text,command),
    platformOutcome:(asked,isCurrent)=>platformCardOutcome(ds,asked,isCurrent),
  });
}

/**
 * What the agent and the conversation learn after the platform was asked for an
 * authorization card. The card itself is the platform bot's direct message to
 * the person: neither the agent's result nor the conversation carries a link.
 */
async function platformCardOutcome(
  ds: DaemonSession, asked: Exclude<PlatformAuthorizationRequestResult, { kind: 'legacy' }>,
  isCurrent?: () => boolean,
): Promise<ProviderAuthResult> {
  const loc = localeForBot(ds.larkAppId);
  const reply = (text: string) => replyInSession(ds, text, isCurrent).catch(() => undefined);
  switch (asked.kind) {
    case 'sent':
      if (asked.deduped) return { status: 'pending', message: t('provider_auth.platform_pending', undefined, loc) };
      await reply(t('auth_link.platform_card_sent', undefined, loc));
      return { status: 'delivered', delivery: 'platform_dm', message: t('provider_auth.platform_sent', undefined, loc) };
    case 'ready':
      return { status: 'ready', message: t('provider_auth.platform_ready', undefined, loc) };
    case 'undeliverable':
      if (!asked.repeat) await reply(t('auth_link.platform_undeliverable', { url: platformAuthorizeUrl() ?? '' }, loc));
      return { status: 'undeliverable', message: t('provider_auth.platform_undeliverable', undefined, loc) };
    case 'request_cap':
      if (!asked.repeat) await reply(t('auth_link.platform_request_cap', { url: platformAuthorizeUrl() ?? '' }, loc));
      return { status: 'unavailable', message: t('provider_auth.platform_request_cap', undefined, loc) };
    case 'unavailable':
      return { status: 'unavailable', message: t('provider_auth.platform_unavailable', undefined, loc) };
  }
}

/**
 * {@link deliverAuthLink} bound to this conversation and person, carrying
 * whatever else the person lacks in the same message. The agent only ever
 * gets the delivery outcome.
 */
export function authLinkDeliverer(
  ds: DaemonSession, cfg: ReturnType<typeof getBot>['config'], openId: string, provider: AuthProvider | 'lark-cli',
  published: PublishedIdentity, isCurrent?: () => boolean, directCard = false,
): (text: string, privateCommand: string) => Promise<AuthLinkDelivery> {
  const loc = localeForBot(ds.larkAppId);
  const privateChat = ds.chatType === 'p2p' && !directCard;
  const beforeWrite = () => { if (isCurrent?.() === false) throw new AuthLinkWriteCancelledError(); };
  return async (text, privateCommand) => {
    const others = (await missingAuthorizationEntries(cfg, openId, { except: provider, ...(published ? { published } : {}) }).catch(() => []))
      .flatMap(({ provider: other, url }) => url
        ? [t('auth_link.also_needed', { capability: other === 'meego' ? 'meego' : capabilityOfTool(other), url }, loc)] : []);
    return deliverAuthLink({
      privateChat,
      openId,
      text: [text, ...others].join('\n\n'),
      locale: loc,
      privateCommand,
      replyInPlace: content => replyInSession(ds, content, isCurrent),
      sendDirect: (to, content) => sendUserMessage(ds.larkAppId, to,directCard ? authLinkCard(content) : content,
        directCard ? 'interactive' : 'text',undefined,undefined,{beforeWrite}),
      ...(privateChat ? {} : { sendEphemeral: (to: string, card: string) => sendEphemeralCard(ds.larkAppId, ds.chatId, to, card,{beforeWrite}) }),
      outOfRange: () => outOfRangeEscalation(ds.larkAppId, openId, isCurrent),
      isCurrent,
    }).catch(err => {
      logger.warn(`[session-auth] session=${ds.session.sessionId} provider=${provider} link not delivered: ${err instanceof Error ? err.message : String(err)}`);
      return 'dm_failed' as const;
    });
  };
}

/** Sends the person the shared-login consent card privately and says in the conversation where it went. */
function sharedLoginConsentOffer(
  ds: DaemonSession, openId: string, provider: AuthProvider, tenant?: MeegoTenant, isCurrent?: () => boolean,
): () => Promise<'dm' | 'ephemeral' | 'failed'> {
  const loc = localeForBot(ds.larkAppId);
  const vars = { provider: PROVIDER_LABEL[provider], command: meegoLoginCommand(tenant) };
  const reply = (key: string) => replyInSession(ds, t(key, vars, loc), isCurrent).catch(() => undefined);
  return async () => {
    const card = sharedLoginConsentCard({ openId, provider: PROVIDER_LABEL[provider], locale: loc });
    const group = ds.chatType !== 'p2p';
    try {
      await sendUserMessage(ds.larkAppId, openId, card, 'interactive');
      if (group) await reply('auth_link.consent_sent_privately');
      return 'dm';
    } catch (error) {
      logger.warn(`[shared-login-consent] consent card DM to ${openId} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (group) {
      try {
        await sendEphemeralCard(ds.larkAppId, ds.chatId, openId, card);
        await reply('auth_link.consent_sent_ephemeral');
        return 'ephemeral';
      } catch { /* reported below */ }
    }
    await reply('auth_link.consent_failed');
    return 'failed';
  };
}

/** Legacy platform without authorization requests: delivers its credentials page privately; the agent gets a status without it. */
async function deliverPlatformAuthorization(
  ds: DaemonSession, cfg: ReturnType<typeof getBot>['config'], openId: string, page: string,
  provider: AuthProvider | 'lark-cli', published?: PublishedIdentity, isCurrent?: () => boolean,
): Promise<ProviderAuthResult> {
  const locale = localeForBot(ds.larkAppId);
  return deliverProviderLink({ provider, openId, locale, chatId: ds.chatId }, platformAuthLink(page, locale), {
    deliver: authLinkDeliverer(ds, cfg, openId, provider, published, isCurrent),
  });
}

/** A plain text line where this session's replies go. */
async function replyInSession(ds: DaemonSession, text: string, isCurrent?: () => boolean): Promise<unknown> {
  if (ds.scope === 'chat' && ds.chatId) {
    const mode = await getChatMode(ds.larkAppId, ds.chatId, { forceRefresh: true });
    if (isCurrent?.() === false) throw new Error('authorization context changed');
    return mode === 'topic' && ds.session.rootMessageId
      ? replyMessage(ds.larkAppId, ds.session.rootMessageId, text, 'text', true)
      : sendMessage(ds.larkAppId, ds.chatId, text, 'text');
  }
  if (isCurrent?.() === false) throw new Error('authorization context changed');
  if (!ds.session.rootMessageId) throw new Error('session has no reply anchor');
  return replyMessage(ds.larkAppId, ds.session.rootMessageId, text, 'text', true);
}

for (const action of ['auth-request', 'auth-status', 'auth-check'] as const) {
  ipcRoute('POST', `/api/sessions/:sessionId/${action}`, async (req, res, params) => {
    let body: Record<string, unknown>;
    try { body = await readBoundedJsonBody(req, 16_384, 1_000); }
    catch (err) {
      if (err instanceof IpcBodyTooLargeError || err instanceof IpcBodyTimeoutError) {
        closeUntrustedRequestAfterResponse(req, res);
      }
      return jsonRes(res, 400, { ok: false, error: 'invalid_auth_request' });
    }
    const ds = findActiveBySessionId(params.sessionId);
    const boundTool = boundLarkToolRequest(req, params.sessionId, ds?.larkAppId);
    const auth = boundTool ? { ok: true as const } : sessionCliIpcAuth(req, ds, params.sessionId, body);
    if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
    if (['callerOpenId', 'openId', 'larkAppId', 'chatId'].some(key => key in body)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_auth_request' });
    }
    const origin = ds?.managedTurnOrigin;
    const denyCurrentActor = (reason: string, detail?: string) => {
      logger.warn(`[session-auth] session=${params.sessionId} action=${action} reason=${reason}${detail ? ` (${detail})` : ''}`);
      return jsonRes(res, 403, { ok: false, error: 'current_actor_unverified' });
    };
    if (!ds || ds.session.status !== 'active' || sessionTransportDisabled(ds)
      || ds.session.vcMeetingReceiver || !ds.worker || ds.worker.killed
      || !origin?.turnId || !origin.capability) {
      return denyCurrentActor('origin_unavailable');
    }
    // Two proof modes for "this request belongs to the current turn":
    //  · Isolated pane (sandbox / read isolation): presents the rotating
    //    capability tuple in the body, cross-checked against managedTurnOrigin.
    //  · Managed host (no relay/channel injected): sends no tuple and instead
    //    proves lineage the way `/api/current-actor` does — the daemon maps the
    //    loopback socket to the client pid and walks it to the live CLI. Never
    //    let a partial/stale tuple fall through to the host path.
    const presentsOriginTuple = 'originCapability' in body || 'originTurnId' in body
      || 'originDispatchAttempt' in body;
    if (presentsOriginTuple) {
      if (body.originCapability !== origin.capability || body.originTurnId !== origin.turnId
        || body.originDispatchAttempt !== origin.dispatchAttempt) {
        return denyCurrentActor('origin_tuple_mismatch');
      }
    } else if (!boundTool) {
      let peerResolveDetail: string | undefined;
      const peer = await resolveLoopbackPeerProcesses({
        remoteAddress: req.socket.remoteAddress,
        remotePort: req.socket.remotePort,
        localPort: req.socket.localPort,
        onRefusal: detail => { peerResolveDetail = detail; },
      });
      let proofRefusal: string | undefined;
      const attested = peer.ok
        ? attestCurrentExecutionLoopbackPeer({
            sessionId: params.sessionId, peer: peer.peer, findSession: findActiveBySessionId,
            onRefusal: reason => { proofRefusal = reason; },
          })
        : null;
      if (!peer.ok || !attested) {
        const diag = describeLoopbackPeerRefusal({ peer, peerResolveDetail, proofRefusal });
        return denyCurrentActor(`execution_${diag.reason}`, diag.detail);
      }
    }
    const cfg = getBot(ds.larkAppId).config;
    if (action === 'auth-request' && 'provider' in body) {
      return await handleProviderAuthRequest(res, ds, params.sessionId, body.provider, body.tenant, body.unattended, body.as);
    }
    // Only the daemon's verified, turn-bound dispatch can supply a delegated
    // human. The CLI still cannot choose a user or an application.
    const speakersOf = (liveOrigin: typeof origin) => governedSpeakers({
      policy: cfg.triggerUserAuth, tool: 'lark-cli', sessionDataDir: config.session.dataDir, sessionId: params.sessionId, origin: liveOrigin,
    });
    // A bound lark tool in a turn nobody started asks for the bot owner's
    // authorization (core/lark-user-owner-fallback). Decided once per request;
    // requestingUser re-checks it against the live bot and the live turn.
    const fallbackTurnId = origin.identityTurnId ?? origin.turnId;
    const initialBotActorOwner = body.as === undefined
      && !getLarkToolDelegation(config.session.dataDir, params.sessionId, fallbackTurnId)
      ? liveBotActorOwnerForOrigin(ds, origin)
      : undefined;
    let ownerFallback: { openId: string; reason: OwnerFallbackReason; turnId: string; callerOpenId?: string } | undefined;
    if (boundTool && body.as === undefined && !initialBotActorOwner
      && !getLarkToolDelegation(config.session.dataDir, params.sessionId, fallbackTurnId)) {
      const ownerOpenId = getOwnerOpenId(ds.larkAppId);
      const frozen = { turnId: fallbackTurnId, ...(origin.callerOpenId ? { callerOpenId: origin.callerOpenId } : {}) };
      if (ownerOpenId && ownerActorTurnFallsBack({ bot: cfg, session: ds.session, ownerOpenId, turnId: fallbackTurnId,
        principalOpenId: origin.callerOpenId, speakers: origin.speakers,
        provenanceIncomplete: origin.provenanceIncomplete })) {
        ownerFallback = { openId: ownerOpenId, reason: 'owner_actor', ...frozen };
      } else if (!origin.callerOpenId || principalIsBot({ trustedCaller: origin.trustedCaller, principalOpenId: origin.callerOpenId })) {
        const decision = await decideOwnerFallback({
          bot: cfg, session: ds.session, ownerOpenId,
          turn: { turnId: fallbackTurnId, trustedCaller: origin.trustedCaller, principalOpenId: origin.callerOpenId,
            speakers: origin.speakers, delegated: false, provenanceIncomplete: origin.provenanceIncomplete },
          lookups: ownerFallbackLookups(ds, ds.larkAppId, fallbackTurnId),
        });
        if (decision.use === 'owner') ownerFallback = { openId: decision.openId, reason: decision.reason, ...frozen };
      }
    }
    const ownerFallbackLive = (liveOrigin: NonNullable<typeof origin>): boolean => !!ownerFallback
      && (liveOrigin.identityTurnId ?? liveOrigin.turnId) === ownerFallback.turnId
      && liveOrigin.callerOpenId === ownerFallback.callerOpenId
      && ownerFallbackStillHolds(ds, ownerFallback);
    const requestingUser = (): string | undefined => {
      const liveOrigin = ds.managedTurnOrigin;
      if (!liveOrigin?.turnId) return undefined;
      const liveIdentityTurnId = liveOrigin.identityTurnId ?? liveOrigin.turnId;
      if (!allowsPersonalIdentityForTurn(liveIdentityTurnId, getBot(ds.larkAppId).config.triggerUserAuth)
        && !(ownerFallback?.reason === 'owner_actor' && ownerFallbackLive(liveOrigin))) return undefined;
      const grant = currentLarkToolDelegation(config.session.dataDir, params.sessionId, liveIdentityTurnId);
      if (!grant) {
        if (body.as === undefined) {
          const botActorOwner = liveBotActorOwnerForOrigin(ds, liveOrigin);
          if (botActorOwner) return botActorOwner.openId;
          if (ownerFallbackLive(liveOrigin)) return ownerFallback!.openId;
        }
        // `BOTMUX_AS` names the speaker asked; else the turn principal.
        const principal = liveOrigin.callerOpenId ? { openId: liveOrigin.callerOpenId, turnId: liveIdentityTurnId } : undefined;
        const speaker = chooseTurnSpeaker(principal, speakersOf(liveOrigin), body.as);
        const chosen = speaker.ok ? speaker.speaker?.openId : undefined;
        return body.as === undefined || (chosen && isUsableOpenId(chosen)) ? chosen : undefined;
      }
      if (grant.denialReason || !grant.targetOpenId || !grant.tools.includes('lark-cli')
        || !triggerUserAuthApplies(getBot(ds.larkAppId).config.triggerUserAuth, 'lark-cli')) return undefined;
      return grant.targetOpenId;
    };
    const identityTurnId = origin.identityTurnId ?? origin.turnId;
    const delegated = getLarkToolDelegation(config.session.dataDir, params.sessionId, identityTurnId);
    if (body.as !== undefined && !speakersOf(origin)) return jsonRes(res, 403, { ok: false, error: 'as_unavailable' });
    const callerOpenId = requestingUser();
    if (!callerOpenId) return denyCurrentActor('caller_unavailable');
    // The owner's authorization for a turn nobody started: its entry always
    // goes to the owner privately, never into the conversation.
    const actingAsOwnerFallback = !!ownerFallback && callerOpenId === ownerFallback.openId;
    const actingAsBotActorOwner = !!initialBotActorOwner && callerOpenId === initialBotActorOwner.openId;
    const actingAsOwner = actingAsOwnerFallback || actingAsBotActorOwner;
    if (actingAsOwnerFallback && (action === 'auth-request' || action === 'auth-check')) {
      logger.info(ownerFallbackAuditLine({ appId: ds.larkAppId, sessionId: params.sessionId, turnId: fallbackTurnId,
        decision: { use: 'owner', openId: ownerFallback!.openId, reason: ownerFallback!.reason },
        result: action === 'auth-check' ? 'auth_check' : 'auth_request' }));
    } else if (actingAsBotActorOwner && (action === 'auth-request' || action === 'auth-check')) {
      logger.info(botActorOwnerAuditLine({
        route: action, appId: ds.larkAppId, sessionId: params.sessionId,
        turnId: fallbackTurnId, owner: initialBotActorOwner,
      }));
    }
    const originCallerOpenId = origin.callerOpenId;
    const turnId = origin.turnId;
    const capability = origin.capability;
    const attempt = origin.dispatchAttempt;
    const worker = ds.worker;
    const generation = ds.workerGeneration;
    const isCurrent = () => findActiveBySessionId(params.sessionId) === ds
      && ds.session.status === 'active' && ds.worker === worker && !worker.killed
      && ds.workerGeneration === generation && ds.managedTurnOrigin?.callerOpenId === originCallerOpenId
      && ds.managedTurnOrigin?.turnId === turnId && ds.managedTurnOrigin?.capability === capability
      && (ds.managedTurnOrigin.identityTurnId ?? ds.managedTurnOrigin.turnId) === identityTurnId
      && ds.managedTurnOrigin?.dispatchAttempt === attempt && requestingUser() === callerOpenId
      && JSON.stringify(getLarkToolDelegation(config.session.dataDir, params.sessionId, identityTurnId)) === JSON.stringify(delegated);
    // An accepted grant outlives its originating turn: the daemon-side poll
    // keeps completing it while the session/app stay valid (isAuthorizationValid),
    // and auth-status publishes the token only to a live turn whose caller is
    // the same human (frozen on the request). A different caller stays refused.
    if (larkUserNative(cfg.triggerUserAuth) || (!boundTool && !triggerUserAuthApplies(cfg.triggerUserAuth, 'lark-cli'))) {
      return jsonRes(res, 409, { ok: false, error: 'lark_user_auth_disabled' });
    }

    if (action === 'auth-status') {
      const request = typeof body.requestId === 'string' ? sessionAuthRequests.get(body.requestId) : undefined;
      if (!request || request.sessionId !== params.sessionId || request.appId !== ds.larkAppId) {
        return jsonRes(res, 409, { ok: false, error: 'auth_request_expired' });
      }
      // A different human (including a different human behind the same bot)
      // must not poll or publish the previous person's grant.
      if (request.callerOpenId !== callerOpenId) {
        return jsonRes(res, 409, { ok: false, error: 'auth_turn_changed' });
      }
      if (!request.isValid()) {
        return jsonRes(res, 409, { ok: false, error: 'auth_request_expired' });
      }
      // F3: the live worker's spawn decision conflicts with this session's
      // structural binding — publish on neither model; stop the CLI wait.
      if (!boundTool && identityDecisionConflict(ds)) {
        return jsonRes(res, 409, { ok: false, error: 'auth_identity_decision_conflict' });
      }
      const result = await request.poll();
      if (!request.isValid()) {
        return jsonRes(res, 409, { ok: false, error: 'auth_request_expired' });
      }
      if (result.status === 'pending') return jsonRes(res, 200, { ok: true, status: 'pending' });
      if (result.status === 'failed') {
        return jsonRes(res, 400, {
          ok: false, status: 'failed', error: result.error,
          ...authorizationFailureDetails(result, localeForBot(ds.larkAppId)),
        });
      }
      if (isCurrent() && request.isCurrent()) {
        if (!boundTool) {
          const storageModel = identityStorageModelForDaemonSession(ds);
          if (!refreshSessionIdentity(config.session.dataDir, params.sessionId, {
            tool: 'lark-cli', appId: cfg.larkAppId, userAccessToken: result.token, turnId: identityTurnId,
            openId: callerOpenId,
          }, storageModel)) {
            // Material for this turn is gone for good (collected / never
            // prepared / daemon restarted): polling until the deadline could
            // never succeed. Only while the material still exists does the
            // failure mean "worker has not flipped the live turn yet", which
            // keeps the client polling.
            if (!sessionIdentityMaterialPresent(
              config.session.dataDir, params.sessionId, 'lark-cli', identityTurnId, storageModel,
            )) {
              return jsonRes(res, 409, { ok: false, error: 'auth_identity_snapshot_missing' });
            }
            return jsonRes(res, 200, { ok: true, status: 'pending' });
          }
        }
        return jsonRes(res, 200, { ok: true, status: 'ready' });
      }
      // The turn rotated while the human was authorizing (typically their own
      // follow-up message). Hand the freshly granted token to the LIVE turn only
      // when its caller is the same human who approved this request; a different
      // caller keeps the strict auth_turn_changed refusal. The route auth above
      // already proves the calling process belongs to the live turn.
      const liveDs = findActiveBySessionId(params.sessionId);
      const liveOrigin = liveDs === ds ? ds.managedTurnOrigin : liveDs?.managedTurnOrigin;
      const samePrincipalLive = !!liveDs && liveDs.session.status === 'active'
        && !!liveDs.worker && !liveDs.worker.killed
        && liveDs === ds && requestingUser() === request.callerOpenId && !!liveOrigin?.turnId;
      if (!samePrincipalLive) {
        return jsonRes(res, 409, { ok: false, error: 'auth_turn_changed' });
      }
      // A bound lark tool resolves its own identity from the token store; the
      // daemon publishes no session identity for it.
      if (boundTool) {
        return jsonRes(res, 200, { ok: true, status: 'ready' });
      }
      const storageModel = identityStorageModelForDaemonSession(ds);
      const liveIdentityTurnId = liveOrigin!.identityTurnId ?? liveOrigin!.turnId!;
      if (!refreshSessionIdentity(config.session.dataDir, params.sessionId, {
        tool: 'lark-cli',
        appId: cfg.larkAppId,
        userAccessToken: result.token,
        turnId: liveIdentityTurnId,
        openId: request.callerOpenId,
      }, storageModel)) {
        // The worker has not started executing the live turn yet; the request
        // stays registered until TTL, so the waiting CLI polls again and the
        // same-principal mapping is retried once the live turn marker flips.
        // If the live turn's material is already gone, polling cannot succeed.
        if (!sessionIdentityMaterialPresent(
          config.session.dataDir, params.sessionId, 'lark-cli', liveIdentityTurnId, storageModel,
        )) {
          return jsonRes(res, 409, { ok: false, error: 'auth_identity_snapshot_missing' });
        }
        return jsonRes(res, 200, { ok: true, status: 'pending' });
      }
      return jsonRes(res, 200, { ok: true, status: 'ready' });
    }

    if (!Array.isArray(body.scopes) || body.scopes.length > 100
      || (action === 'auth-check' && body.scopes.length === 0)
      || body.scopes.some(scope => typeof scope !== 'string' || !scope || scope.length > 256)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_auth_request' });
    }
    const scopes = [...new Set(body.scopes as string[])];
    const unknownScopes = await unknownLarkUserScopes(scopes, {
      bot: cfg,
      allowUnknown: body.allowUnknown === true,
    });
    if (unknownScopes.length) {
      // A well-formed name left over means --allow-unknown was not in effect.
      const allowUnknownHelps = unknownScopes.some(isValidLarkScopeSyntax);
      return jsonRes(res, 400, {
        ok: false, error: 'unknown_scopes', scopes: unknownScopes,
        hint: '这些权限名不在 botmux 的飞书权限清单里。先核对拼写，照飞书报错里的 missing_scopes 原样填；'
          + '创建或编辑文档优先用 docx:document:create、docx:document:write_only 这类细分权限，docx:document、drive:drive 这类大权限可能无法申请。'
          + (allowUnknownHelps ? '确认权限名合法（例如飞书新开放的权限）时，加 --allow-unknown 重试。' : ''),
      });
    }

    const cached = delegated ? undefined : getIdentity(ds.larkAppId, callerOpenId);
    const identity = delegated ? { type: 'user' as const, openId: callerOpenId }
      : cached?.type === 'user' && ['sender', 'message_api', 'contact_api'].includes(cached.source)
      ? cached
      : await resolveVerifiedUserIdentity(ds.larkAppId, callerOpenId);
    if (!identity || identity.type !== 'user' || identity.openId !== callerOpenId || !isCurrent()) {
      return denyCurrentActor(!isCurrent() ? 'origin_changed_during_identity_lookup' : 'identity_unverified');
    }

    if (action === 'auth-check') {
      const liveCfg = getBot(ds.larkAppId).config;
      if (larkUserNative(liveCfg.triggerUserAuth) || (!boundTool && !triggerUserAuthApplies(liveCfg.triggerUserAuth, 'lark-cli'))) {
        return jsonRes(res, 409, { ok: false, error: 'lark_user_auth_disabled' });
      }
      const appId = liveCfg.larkAppId;
      const brand = normalizeBrand(liveCfg.brand);
      const larkPolicy = boundLarkPlatformPolicy(liveCfg);
      if (larkPolicy === 'platform-only') {
        return jsonRes(res, 200, {
          ok: true,
          status: 'unavailable',
          reason: 'platform_scopes_unverifiable',
          credentialSource: 'platform',
          requestedScopes: scopes,
          grantedScopes: [],
          missingScopes: scopes,
        });
      }
      const checked = checkUserTokenScopes(appId, brand, callerOpenId, scopes);
      if (!isCurrent()) {
        return denyCurrentActor('origin_changed_during_scope_check');
      }
      if (checked.state === 'ready') {
        return jsonRes(res, 200, {
          ok: true,
          status: 'ready',
          credentialSource: 'local',
          requestedScopes: scopes,
          grantedScopes: checked.grantedScopes,
          missingScopes: [],
          ...(checked.expiresAt ? { expiresAt: checked.expiresAt } : {}),
          ...(checked.refreshExpiresAt ? { refreshExpiresAt: checked.refreshExpiresAt } : {}),
        });
      }
      if (checked.state === 'missing') {
        return jsonRes(res, 200, {
          ok: true,
          status: 'missing',
          credentialSource: 'local',
          requestedScopes: scopes,
          grantedScopes: checked.grantedScopes,
          missingScopes: checked.missingScopes,
          ...(checked.expiresAt ? { expiresAt: checked.expiresAt } : {}),
          ...(checked.refreshExpiresAt ? { refreshExpiresAt: checked.refreshExpiresAt } : {}),
        });
      }
      if (checked.state === 'needs_login') {
        if (larkPolicy === 'prefer-bot-app' && !!platformAuthorizeUrl()) {
          return jsonRes(res, 200, {
            ok: true,
            status: 'unavailable',
            reason: 'no_local_grant_platform_unverifiable',
            credentialSource: 'platform',
            requestedScopes: scopes,
            grantedScopes: [],
            missingScopes: scopes,
          });
        }
        return jsonRes(res, 200, {
          ok: true,
          status: 'missing',
          reason: 'needs_login',
          credentialSource: 'local',
          requestedScopes: scopes,
          grantedScopes: [],
          missingScopes: scopes,
        });
      }
      return jsonRes(res, 200, {
        ok: true,
        status: 'unavailable',
        reason: 'scope_metadata_unavailable',
        credentialSource: 'local',
        requestedScopes: scopes,
        grantedScopes: [],
        missingScopes: scopes,
        ...(checked.expiresAt ? { expiresAt: checked.expiresAt } : {}),
        ...(checked.refreshExpiresAt ? { refreshExpiresAt: checked.refreshExpiresAt } : {}),
      });
    }
    const appId = cfg.larkAppId;
    const brand = normalizeBrand(cfg.brand);
    const appSecret = cfg.larkAppSecret;
    const larkPolicy = boundLarkPlatformPolicy(cfg);
    // Config edits replace the policy on the existing config object. Freeze the
    // Lark decision before awaiting OAuth, leaving other capabilities independent.
    const authorizationPolicyStillCurrent = () => {
      try {
        const live = getBot(appId).config;
        return live.larkAppSecret === appSecret && normalizeBrand(live.brand) === brand
          && !larkUserNative(live.triggerUserAuth)
          && (!!boundTool || triggerUserAuthApplies(live.triggerUserAuth, 'lark-cli'))
          && boundLarkPlatformPolicy(live) === larkPolicy;
      } catch { return false; }
    };
    const authorizationOriginStillCurrent = () => authorizationPolicyStillCurrent() && isCurrent();
    // A person with no grant to this bot's application usually cannot give one
    // (the app's availability range excludes them); their lark-cli identity
    // comes from the platform, so send them there instead of a dead link.
    const platformRedirect = await platformAuthRequestRedirect({
      bot: cfg, openId: callerOpenId, delegated: !!delegated, scopes,
      botAppToken: openId => resolveUserToken(appId, appSecret, brand, openId, undefined, cfg.openApiBaseUrl),
    });
    if (!authorizationPolicyStillCurrent()) return jsonRes(res, 409, { ok: false, error: 'auth_request_expired' });
    if (!isCurrent()) return denyCurrentActor('origin_changed_during_platform_lookup');
    // Nobody attends an unattended run: its authorization entry goes to the person
    // privately, once, and the request is answered at once, never waited on.
    const unattendedTurn = isUnattendedIdentityTurnId(identityTurnId) && triggerUserAuthApplies(cfg.triggerUserAuth, 'lark-cli');
    const deliverUnattendedEntry = (url: string | null, current: () => boolean) => noticeUnattendedLapse({
      appId: ds.larkAppId, openId: callerOpenId, locale: localeForBot(ds.larkAppId), botConfig: cfg, provider: 'lark-cli', url, scopes,
      ...unattendedTask(ds.larkAppId, ds.session.sessionId, identityTurnId, localeForBot(ds.larkAppId)),
      isCurrent: current,
      sendDirect: privateNoticeSender(ds.larkAppId, ds, current),
    });
    const unattendedRefused = (outcome?: UnattendedNoticeOutcome) => jsonRes(res, 409, {
      ok: false, status: 'refused', error: 'unattended_turn',
      message: unattendedRefusalText(outcome, 'lark-user', localeForBot(ds.larkAppId)),
    });
    if (platformRedirect && unattendedTurn) {
      return unattendedRefused(await deliverUnattendedEntry(platformRedirect.authorizeUrl ?? null, authorizationOriginStillCurrent));
    }
    if (platformRedirect) {
      let result: ProviderAuthResult | undefined;
      if (!delegated) {
        const asked = await askPlatformToAuthorize({ botConfig: cfg, openId: callerOpenId, scopes,
          sessionId: params.sessionId, turnId, isCurrent: authorizationOriginStillCurrent });
        if (!authorizationOriginStillCurrent()) return jsonRes(res, 409, { ok: false, error: 'auth_request_expired' });
        const page = platformRedirect.authorizeUrl;
        result = asked.kind !== 'legacy' ? await platformCardOutcome(ds, asked, authorizationOriginStillCurrent)
          : page ? await deliverPlatformAuthorization(ds, cfg, callerOpenId, page, 'lark-cli', undefined, authorizationOriginStillCurrent) : undefined;
      }
      return jsonRes(res, 409, {
        ok: false, error: 'platform_authorization_required',
        message: [result?.message, platformRedirect.error].filter(Boolean).join(' '),
      });
    }
    // Issuance is turn-bound; an accepted grant belongs to this app/user and
    // session until its own deadline. A different speaker cannot claim it.
    const requestId = randomBytes(32).toString('hex');
    let accepted = false;
    const isAuthorizationValid = () => {
      if (!authorizationPolicyStillCurrent()) return false;
      // During issuance the originating turn must still be the live one.
      if (!accepted) return isCurrent();
      const tracked = sessionAuthRequests.get(requestId);
      if (!tracked || tracked.expiresAt <= Date.now()) return false;
      const live = findActiveBySessionId(params.sessionId);
      if (live !== ds || ds.session.status !== 'active' || !ds.worker || ds.worker.killed
        || ds.larkAppId !== appId || sessionTransportDisabled(ds)) return false;
      // While no turn is live (the gap after the Agent ended the originating
      // turn), the daemon may keep completing the grant server-side. Once a new
      // turn has an effective user — including a delegated target — it must be
      // the same human frozen on this request; a dispatch bot or another human
      // retires the grant.
      const liveCaller = requestingUser();
      return liveCaller === undefined || liveCaller === callerOpenId;
    };
    // Authorization links reach only the initiator. In anything but the 1:1
    // chat with the bot, botmux DMs the link itself and the agent never sees it:
    // a link posted to a group lets any member authorize as themselves.
    const privateChat = ds.chatType === 'p2p' && !actingAsOwner;
    const loc = localeForBot(ds.larkAppId);
    const agentDeliveryKey = (delivery: string | undefined) => actingAsOwner
      ? (delivery === 'ephemeral' ? 'auth_link.owner_fallback_ephemeral_agent' : 'auth_link.owner_fallback_dm_agent')
      : (delivery === 'ephemeral' ? 'auth_link.request_ephemeral_agent'
        : delivery === 'platform_dm' ? 'auth_link.request_platform_agent' : 'auth_link.request_dm_agent');
    for (const [requestId, request] of sessionAuthRequests.entries()) {
      if (request.sessionId === params.sessionId && request.appId === cfg.larkAppId
        && request.callerOpenId === callerOpenId && request.status === 'pending' && request.isValid()
        && request.expiresAt > Date.now()
        && scopes.every(scope => request.authorization.scopes.includes(scope))) {
        if (unattendedTurn) return unattendedRefused();
        const remaining = Math.max(1, Math.ceil((request.expiresAt - Date.now()) / 1_000));
        // Outside a 1:1 chat the link already went to the person privately when
        // this request was created; never hand it to the agent to post.
        if (!privateChat) {
          if (!request.delivery) return jsonRes(res, 409, { ok: false, requestId, error: 'auth_link_delivery_pending' });
          return jsonRes(res, 200, { ok: true, requestId, delivery: request.delivery,
            message: t(agentDeliveryKey(request.delivery), undefined, loc),
            scopes: request.authorization.scopes, expiresIn: remaining, autoCallback: true });
        }
        return jsonRes(res, 200, { ok: true, requestId, authUrl: request.authorization.authUrl,
          scopes: request.authorization.scopes, expiresIn: remaining, autoCallback: true });
      }
    }
    let authorization: Awaited<ReturnType<typeof requestUserAuthorization>>;
    try {
      authorization = await requestUserAuthorization(
        appId, appSecret, brand, scopes, callerOpenId, isAuthorizationValid, cfg.openApiBaseUrl,
      );
    } catch {
      if (!authorizationPolicyStillCurrent()) return jsonRes(res, 409, { ok: false, error: 'auth_request_expired' });
      return jsonRes(res, 502, { ok: false, error: 'authorization_request_failed' });
    }
    if (!authorizationPolicyStillCurrent()) return jsonRes(res, 409, { ok: false, error: 'auth_request_expired' });
    if (!isCurrent()) return jsonRes(res, 409, { ok: false, error: 'auth_turn_changed' });
    accepted = true;
    trackSessionAuthorization(requestId, { sessionId: params.sessionId, appId: cfg.larkAppId,
      callerOpenId, identityTurnId, authorization, isCurrent, isValid: isAuthorizationValid });
    if (unattendedTurn) {
      const outcome = await deliverUnattendedEntry(authorization.authUrl, isAuthorizationValid);
      if (outcome !== 'delivered') {
        sessionAuthRequests.get(requestId)?.dispose();
        sessionAuthRequests.delete(requestId);
      }
      return unattendedRefused(outcome);
    }
    if (!privateChat) {
      const delivery = await deliverAuthLink({
        privateChat: false,
        openId: callerOpenId,
        text: [
          t(actingAsOwner ? 'auth_link.owner_fallback_dm_title' : 'auth_link.request_dm_title', undefined, loc),
          authorization.authUrl,
          t('auth_link.request_dm_footer', {
            scopes: authorization.scopes.join(' '),
            minutes: Math.max(1, Math.round(authorization.expiresIn / 60)),
          }, loc),
        ].join('\n'),
        locale: loc,
        // The IPC caller presents the link-free result; do not send a second
        // public notice or make successful private delivery depend on it.
        replyInPlace: async () => undefined,
        sendDirect: async (to, text) => {
          if (!isAuthorizationValid()) throw new Error('auth_request_expired');
          return sendUserMessage(appId, to, text);
        },
        sendEphemeral: async (to, card) => {
          // DM may have taken long enough for cancellation, policy changes or
          // expiry to retire this grant. Do not start another delivery then.
          if (!isAuthorizationValid()) throw new Error('auth_request_expired');
          return sendEphemeralCard(cfg.larkAppId, ds.chatId, to, card);
        },
        ...(actingAsOwner ? {} : { outOfRange: () => outOfRangeEscalation(cfg.larkAppId, callerOpenId, isAuthorizationValid) }),
      });
      const tracked = sessionAuthRequests.get(requestId);
      if (!isAuthorizationValid()) {
        tracked?.dispose();
        sessionAuthRequests.delete(requestId);
        return jsonRes(res, 409, { ok: false, error: 'auth_request_expired' });
      }
      if (delivery !== 'dm' && delivery !== 'ephemeral' && delivery !== 'platform_dm') {
        tracked?.dispose();
        sessionAuthRequests.delete(requestId);
        return jsonRes(res, 409, { ok: false, error: 'auth_link_private_delivery_failed',
          message: t(actingAsOwner ? 'auth_link.owner_fallback_dm_failed_agent'
            : delivery === 'out_of_range' ? 'auth_link.request_out_of_range_agent' : 'auth_link.request_dm_failed_agent',
            { bot: effectiveBotDisplayName(getBot(ds.larkAppId)) }, loc) });
      }
      if (tracked) tracked.delivery = delivery;
      return jsonRes(res, 200, {
        ok: true, requestId, delivery,
        message: t(agentDeliveryKey(delivery), undefined, loc),
        scopes: authorization.scopes, expiresIn: authorization.expiresIn, autoCallback: true,
      });
    }
    return jsonRes(res, 200, {
      ok: true, authUrl: authorization.authUrl, requestId,
      scopes: authorization.scopes, expiresIn: authorization.expiresIn, autoCallback: true,
    });
  });
}

/** 向本会话 CLI 注入一条 allowlist 内的原生斜杠命令（idle 后生效）。
 *  鉴权双路径（见 sessionCliIpcAuth）：trusted-host 签名或本会话 rotating
 *  capability；命令面由 allowlist（默认空=全拒）承担。 */
ipcRoute('POST', '/api/sessions/:sessionId/slash', async (req, res, params) => {
  const body = await readJsonBody<{ command?: string } & Record<string, unknown>>(req)
    .catch(() => ({} as { command?: string } & Record<string, unknown>));
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  // Adopt/observed 会话是收编的用户自有 pane，用户可能正在里面打字——机器注入
  // 会与人的输入交错。与 /suspend、/restart 同款排除。
  if (ds.adoptedFrom || ds.initConfig?.adoptMode) {
    return jsonRes(res, 409, { ok: false, error: 'adopt_inject_unsupported' });
  }
  // Remote backends (riff / mojo) have no TUI to inject a slash line into. For mojo
  // the injection does not no-op either: MojoBackend.write() starts a REAL remote
  // turn, and this IPC carries no credential snapshot (unlike message / raw_input),
  // so an allowlisted slash sent after a JWT rotation or clear would run the turn
  // on the worker's stale token. Refused rather than wired up: this is a TUI-only
  // channel, and the same reasoning already hides the PTY quick-action keys for
  // these backends.
  const injectFrozenType = ds.initConfig?.backendType ?? ds.session.backendType;
  if (injectFrozenType && isRemoteBackendType(injectFrozenType)) {
    return jsonRes(res, 409, { ok: false, error: 'remote_backend_inject_unsupported' });
  }
  if ((!ds.worker || ds.worker.killed) && !isSessionTransferring(ds)) {
    return jsonRes(res, 409, { ok: false, error: 'no_live_worker' });
  }
  const allow = getBotTuiSlashAllow(ds.larkAppId);
  const v = validateSlashInjection(body?.command ?? '', allow);
  if (!v.ok) return jsonRes(res, 403, { ok: false, error: v.error });
  try {
    if (!sendWorkerSessionInput(ds, { type: 'inject_command', command: v.command })) {
      return jsonRes(res, 409, { ok: false, error: 'no_live_worker' });
    }
  } catch {
    // slash 注入无状态（不像 /cd 那样已 repin 记录），send 失败不需要杀进程
    // 冷启动——直接把失败面报给调用方即可。
    return jsonRes(res, 502, { ok: false, error: 'worker_send_failed' });
  }
  jsonRes(res, 200, { ok: true, sessionId: params.sessionId, queued: v.command });
});

const proactiveChatRenameCooldown = new ChatRenameCooldown();

/** Manager mutations require a current human instruction, even on trusted host IPC. */
ipcRoute('POST', '/api/sessions/:sessionId/chat-manager', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => ({} as Record<string, unknown>));
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (sessionTransportDisabled(ds)) return jsonRes(res, 400, { ok: false, error: 'no_feishu_transport' });
  if (ds.chatType !== 'group' || isSessionGroup(ds.chatId)) {
    return jsonRes(res, 400, { ok: false, error: 'regular_group_only' });
  }
  if (body.action === 'status') return jsonRes(res, 200, await getChatManagerStatus(ds.larkAppId, ds.chatId));
  // `set` and `lead-only on` require the per-bot manager switch. `clear`, `lead-only off` and status are
  // intentionally left ungated so an admin can always remove the manager / inspect
  // state even after turning the switch off — the switch gates activation, not removal.
  const plan = planChatManagerMutation(body, getBot(ds.larkAppId).config.chatManagerEnabled === true);
  if (!plan.ok) return jsonRes(res, plan.status, { ok: false, error: plan.error });
  const { getMessageDetail } = await import('../im/lark/client.js');
  const { effectiveBotDisplayName } = await import('../bot-registry.js');
  const human = await authorizeHumanManager({
    sessionId: ds.session.sessionId, appId: ds.larkAppId, chatId: ds.chatId,
    action: plan.authAction,
    claim: body, targetOpenId: getBotOpenId(ds.larkAppId),
    liveOrigin: () => findActiveBySessionId(params.sessionId)?.managedTurnOrigin,
    readMessage: getMessageDetail,
    canOperate: (app, chat, sender) => getBot(app).resolvedAllowedUsers.includes(sender) && canOperate(app, chat, sender),
  });
  if (!human.ok) return jsonRes(res, 403, human);
  const result = plan.action === 'lead-only'
    ? await setChatManagerLeadOnly(ds.larkAppId, ds.chatId, plan.leadOnly as boolean, human.stillCurrent)
    : await changeChatManager(ds.larkAppId, ds.chatId, plan.action,
      effectiveBotDisplayName(getBot(ds.larkAppId)), human.stillCurrent);
  return jsonRes(res, result.ok ? 200 : 409, result);
});
/** Session-scoped external mutation used by the botmux-chat-rename Skill. */
ipcRoute('POST', '/api/sessions/:sessionId/chat-rename', async (req, res, params) => {
  const body = await readJsonBody<{ name?: unknown; proactive?: unknown } & Record<string, unknown>>(req)
    .catch(() => ({} as { name?: unknown; proactive?: unknown } & Record<string, unknown>));
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (sessionTransportDisabled(ds)) return jsonRes(res, 200, { ok: false, error: 'no_feishu_transport' });
  if (ds.chatType !== 'group') return jsonRes(res, 400, { ok: false, error: 'not_group_chat' });
  // Renaming the session's own group is a visible source-group write; a silent
  // listener task must not change its source group. Human dashboard management
  // still uses the host-only PUT /api/groups/:chatId/name route.
  if (isSilentMessageListenerSession(ds.session)) {
    return jsonRes(res, 403, { ok: false, error: 'silent_message_listener' });
  }
  const normalized = normalizeLarkChatName(body.name);
  if (!normalized.ok) return jsonRes(res, 400, normalized);

  const proactive = body.proactive === true;
  const trigger = proactive ? 'ai_proactive' : 'user_explicit';
  const cooldownKey = `${ds.larkAppId}:${ds.chatId}`;
  await chatRenameSerialQueue.run(cooldownKey, async () => {
    const response = await executeChatRename({
      larkAppId: ds.larkAppId,
      chatId: ds.chatId,
      name: normalized.name,
      trigger,
      sessionId: ds.session.sessionId,
      botOpenId: getBotOpenId(ds.larkAppId),
      beforeUpdate: proactive
        ? () => {
            const cooldown = proactiveChatRenameCooldown.check(cooldownKey);
            return cooldown.ok
              ? cooldown
              : { ...cooldown, error: 'rate_limited' as const };
          }
        : undefined,
    }, {
      renameChat: groupsStore.renameChat,
      activeSessions: () => getActiveSessionsRegistry()?.values() ?? [],
      persistSession: sessionStore.updateSession,
      logger,
    });
    if (proactive && response.body.ok && response.body.changed) {
      proactiveChatRenameCooldown.record(cooldownKey);
    }
    return jsonRes(res, response.status, response.body);
  });
});

/** Project-group control plane. The authenticated ordinary-group chat session
 * is the only caller identity; project state is durable and the pinned card is
 * merely a projection that this route recreates if a user withdraws it. */
ipcRoute('POST', '/api/sessions/:sessionId/project', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (sessionTransportDisabled(ds)) return jsonRes(res, 409, { ok: false, error: 'no_feishu_transport' });
  if (ds.chatType !== 'group' || ds.scope !== 'chat') {
    return jsonRes(res, 400, { ok: false, error: 'project_requires_ordinary_group_chat_session' });
  }
  const groupMode = readGroupCollaborationMode(config.session.dataDir, ds.chatId);
  // An unconfigured group remains compatible with legacy dispatches: the CLI
  // probes this route after dispatch and treats project_not_found as a silent
  // no-op. Only an explicit standard-mode choice disables project commands.
  if (groupMode?.mode === 'standard') {
    return jsonRes(res, 409, { ok: false, error: 'project_mode_disabled' });
  }
  if (groupMode?.mode === 'project' && groupMode.coordinatorAppId !== ds.larkAppId) {
    return jsonRes(res, 403, { ok: false, error: 'project_coordinator_required' });
  }
  const action = parseProjectCoordinatorAction(body);
  if (!action) return jsonRes(res, 400, { ok: false, error: 'invalid_project_action' });
  // Item rename has its own human/source-aware route. Exposing the internal
  // action here would let a notice/bot turn bypass that authority boundary.
  if (action.action === 'workstream_rename') {
    return jsonRes(res, 403, { ok: false, error: 'project_workstream_route_required' });
  }
  if (action.action === 'dispatch' || action.action === 'report') {
    if (!/^om_[A-Za-z0-9_-]{1,128}$/.test(action.dispatchRoot)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_dispatch_root' });
    }
    const imported = readProjectAttachmentRecord(config.session.dataDir, action.dispatchRoot);
    if (imported) {
      if (action.action === 'dispatch') {
        // dispatch --into is a coordination message, not authority to rename
        // or re-claim an imported source from a bot/notification turn.
        if (action.title || action.purpose || action.status || action.progress !== undefined
          || action.owners !== undefined) {
          return jsonRes(res, 403, { ok: false, error: 'project_workstream_route_required' });
        }
        const current = readProjectGroup(config.session.dataDir, ds.chatId);
        return current && imported.chatId === ds.chatId && imported.coordinatorLarkAppId === ds.larkAppId
          ? jsonRes(res, 200, { ok: true, project: current })
          : jsonRes(res, 403, { ok: false, error: 'project_coordinator_required' });
      }
      if (!action.expectedAttachment) {
        return jsonRes(res, 403, { ok: false, error: 'project_workstream_route_required' });
      }
    }
  }
  if (action.action === 'report' && action.expectedAttachment && !isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  }
  // Report relay traffic always leaves publication to sync. Only a caller
  // that opts into immediate recovery on the control path can repost inline.
  const cardPublication = action.action === 'report'
    ? 'deferred' : body?.cardPublication === 'repost' ? 'repost' : 'patch';
  try {
    const project = await projectCoordinator.run({
      dataDir: config.session.dataDir,
      chatId: ds.chatId,
      larkAppId: ds.larkAppId,
      coordinatorSessionId: ds.session.sessionId,
      cardPublication,
    }, action, action.action === 'report' && action.expectedAttachment ? () => {
      const record = readProjectAttachmentRecord(config.session.dataDir, ds.chatId, action.dispatchRoot);
      const source = record && sessionStore.getSession(record.source.sessionId);
      const mode = readGroupCollaborationMode(config.session.dataDir, ds.chatId);
      if (!record || record.phase !== 'active' || record.state !== 'active'
        || record.source.sessionId !== action.expectedAttachment!.sourceSessionId
        || record.revision !== action.expectedAttachment!.revision
        || record.coordinatorSessionId !== ds.session.sessionId
        || record.coordinatorLarkAppId !== ds.larkAppId
        || source?.status !== 'active' || source.larkAppId !== record.source.larkAppId
        || source.chatId !== record.chatId || source.rootMessageId !== record.rootMessageId
        || (source.projectRouteRevision ?? 1) !== record.source.routeRevision
        || mode?.mode !== 'project' || mode.coordinatorAppId !== ds.larkAppId
        || !mode.workerAppIds?.includes(record.source.larkAppId)) throw new Error('project_attachment_revision_conflict');
    } : undefined);
    if (cardPublication === 'deferred') projectCardRuntimeObserver?.(ds.chatId);
    if (action.action === 'init') {
      await refreshProjectImportCardsForChat({
        coordinatorAppId: ds.larkAppId,
        chatId: ds.chatId,
      }).catch(() => undefined);
    }
    return jsonRes(res, 200, { ok: true, project });
  } catch (error) {
    const detail = ipcErrorText(error);
    const status = detail === 'project_not_found' ? 404
      : detail === 'project_already_exists' || detail === 'project_coordinator_mismatch' ? 409
        : detail.startsWith('invalid_') || detail === 'title_and_goal_required' || detail === 'workstream_not_found'
          || detail === 'project_workstream_title_required' || detail === 'project_workstream_title_too_long' ? 400
          : 502;
    return jsonRes(res, status, { ok: false, error: detail });
  }
});

// ─── 编排任务树卡片 ──────────────────────────────────────────────────────────

/** Shown (via the CLI) when the default-off task-tree card is invoked while
 *  disabled. Produced by the daemon because sandboxed/read-isolated CLIs cannot
 *  read the host global config themselves. */
const DISPATCH_TASK_TREE_DISABLED_HINT = '任务树卡片默认关闭：在 Dashboard「全局设置 → 多话题编排 → 任务树卡片」开启，或设 BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED=true。';

const dispatchTaskTreeCards = createDispatchTaskTreeCards({
  dataDir: () => config.session.dataDir,
  listSessions: roots => listDispatchTreeSessionRows(roots, config.session.dataDir),
  localAppIds: () => knownBotAppIds({ dataDir: config.session.dataDir }),
  resolveThreadId: (larkAppId, messageId) => getMessageThreadId(larkAppId, messageId),
  post: (orch, cardJson) => orch.rootMessageId
    ? replyMessage(orch.larkAppId, orch.rootMessageId, cardJson, 'interactive', true)
    : sendMessage(orch.larkAppId, orch.chatId, cardJson, 'interactive'),
  update: (larkAppId, messageId, cardJson) => updateMessage(larkAppId, messageId, cardJson),
  isMessageGone: isTaskTreeCardGone,
  brand: larkAppId => getBotBrand(larkAppId),
  log: message => logger.warn(message),
});

function taskTreeOrchestrator(ds: NonNullable<ReturnType<typeof findActiveBySessionId>>): TaskTreeOrchestrator {
  const scope = ds.scope ?? ds.session.scope ?? 'thread';
  return {
    sessionId: ds.session.sessionId,
    larkAppId: ds.larkAppId,
    chatId: ds.chatId,
    ...(scope !== 'chat' && ds.session.rootMessageId ? { rootMessageId: ds.session.rootMessageId } : {}),
    title: ds.session.title,
  };
}

function taskTreeRequirement(body: Record<string, unknown> | undefined): { id?: string; url?: string } | undefined {
  const id = typeof body?.taskId === 'string' && body.taskId.trim() ? body.taskId.trim().slice(0, 128) : undefined;
  const url = typeof body?.taskUrl === 'string' ? safeRequirementUrl(body.taskUrl.slice(0, 2048)) : undefined;
  return id || url ? { ...(id ? { id } : {}), ...(url ? { url } : {}) } : undefined;
}

/** `botmux dispatch tree` and the dispatch CLI: refresh (or first post) this
 *  orchestrating session's task-tree card. Same session-scoped auth as /project. */
ipcRoute('POST', '/api/sessions/:sessionId/dispatch-tree', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'session_bot_mismatch' });
  if (sessionTransportDisabled(ds)) return jsonRes(res, 409, { ok: false, error: 'no_feishu_transport' });
  // `botmux dispatch tree --json` and `--root` opt into the structured tree.
  // Existing callers omit it and see byte-identical responses.
  const includeTree = body?.includeTree === true;
  const requirement = taskTreeRequirement(body);
  // Default-off feature gate (3.2(c)): when off, behave exactly as the
  // pre-card build — no entry label write, no card record file, no post/patch.
  if (isBotTaskProgressEnabled(ds.larkAppId)) {
    try { refreshStreamingCardUsage(ds); } catch { /* best-effort live repaint */ }
  }
  // A JSON view is a read: it may build the same tree without any card write.
  if (!isDispatchTaskTreeCardEnabled()) {
    if (!includeTree) {
      return jsonRes(res, 200, { ok: true, enabled: false, hint: DISPATCH_TASK_TREE_DISABLED_HINT, text: '', messageId: null, posted: false, nodes: 0 });
    }
    try {
      const result = await dispatchTaskTreeCards.read(taskTreeOrchestrator(ds), requirement ? { requirement } : {});
      return jsonRes(res, 200, {
        ok: true, enabled: false, hint: DISPATCH_TASK_TREE_DISABLED_HINT,
        text: result.text, messageId: null, posted: false, nodes: result.tree.nodes.length, tree: result.tree,
      });
    } catch (error) {
      return jsonRes(res, 502, { ok: false, error: ipcErrorText(error) });
    }
  }
  try {
    const dispatchRoot = typeof body?.dispatchRoot === 'string' ? body.dispatchRoot : '';
    if (dispatchRoot && (body?.kind === 'review' || body?.kind === 'task')) {
      // Only this session's own dispatch entries can be labelled.
      await updateDispatchRegistry(join(config.session.dataDir, 'orchestrate-dispatch.json'), registry => {
        const entry = registry[dispatchRoot] as Record<string, unknown> | undefined;
        if (entry && entry.orchSessionId === ds.session.sessionId) entry.kind = body.kind;
      });
    }
    const result = await dispatchTaskTreeCards.refresh(taskTreeOrchestrator(ds), requirement ? { requirement } : {});
    return jsonRes(res, 200, {
      ok: true, enabled: true, text: result.text, messageId: result.messageId ?? null,
      posted: result.posted, nodes: result.tree.nodes.length,
      ...(includeTree ? { tree: result.tree } : {}),
    });
  } catch (error) {
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(error) });
  }
});

/** A child's report landed (recorded on the dispatch entry by the reporting
 *  daemon): patch the orchestrator's card. Host-local callers only. */
ipcRoute('POST', '/api/dispatch-tree/refresh', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => undefined);
  const sessionId = typeof body?.orchSessionId === 'string' ? body.orchSessionId : '';
  const ds = sessionId ? findActiveBySessionId(sessionId) : undefined;
  if (!ds || ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (sessionTransportDisabled(ds)) return jsonRes(res, 409, { ok: false, error: 'no_feishu_transport' });
  if (isBotTaskProgressEnabled(ds.larkAppId)) {
    try { refreshStreamingCardUsage(ds); } catch { /* best-effort live repaint */ }
  }
  // Default-off: no card refresh (and no card record write) when disabled.
  if (!isDispatchTaskTreeCardEnabled()) {
    return jsonRes(res, 200, { ok: true, enabled: false, hint: DISPATCH_TASK_TREE_DISABLED_HINT, messageId: null, posted: false });
  }
  try {
    const result = await dispatchTaskTreeCards.refresh(taskTreeOrchestrator(ds));
    return jsonRes(res, 200, { ok: true, enabled: true, messageId: result.messageId ?? null, posted: result.posted });
  } catch (error) {
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(error) });
  }
});

// ─── 决策看板（管家 bot 的 daemon 是唯一写入方）──────────────────────────────

const DECISION_BOARD_BODY_MAX_BYTES = 16 * 1024 * 1024;
const DECISION_BOARD_AUTHOR_RE = /^(?:owner|local|u:[A-Za-z0-9_-]{1,128})$/;

/** `botmux assign …`：会话内 CLI，复用本会话轮换 capability 鉴权与 dispatch 同口径的 owner/管家权限判定。 */
const TASK_ROUTING_BODY_MAX_BYTES = 64 * 1024;
const TOPIC_SETTLEMENT_TOKEN_TTL_MS = 15 * 60_000;
const TOPIC_SETTLEMENT_TOKEN_MAX = 512;
const topicSettlementTokens = new Map<string, { sessionId: string; token: string; createdAt: number }>();

function pruneTopicSettlementTokens(now: number): void {
  for (const [k, entry] of topicSettlementTokens) {
    if (now - entry.createdAt > TOPIC_SETTLEMENT_TOKEN_TTL_MS) {
      topicSettlementTokens.delete(k);
    }
  }
  while (topicSettlementTokens.size > TOPIC_SETTLEMENT_TOKEN_MAX) {
    const oldest = topicSettlementTokens.keys().next().value;
    if (!oldest) break;
    topicSettlementTokens.delete(oldest);
  }
}

function issueTopicSettlementToken(recordId: string, sessionId: string): string {
  const now = Date.now();
  pruneTopicSettlementTokens(now);
  const token = randomBytes(16).toString('hex');
  topicSettlementTokens.set(recordId, { sessionId, token, createdAt: now });
  return token;
}

function verifyTopicSettlementToken(recordId: string, sessionId: string, supplied: string): boolean {
  const entry = topicSettlementTokens.get(recordId);
  if (!entry) return false;
  if (Date.now() - entry.createdAt > TOPIC_SETTLEMENT_TOKEN_TTL_MS) {
    topicSettlementTokens.delete(recordId);
    return false;
  }
  if (entry.sessionId !== sessionId) return false;
  const a = Buffer.from(entry.token, 'utf8');
  const b = Buffer.from(supplied, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

ipcRoute('POST', '/api/sessions/:sessionId/task-routing', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req, TASK_ROUTING_BODY_MAX_BYTES).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'session_bot_mismatch' });

  const action = body?.action;
  if (
    action !== 'status'
    && action !== 'recommend'
    && action !== 'history'
    && action !== 'run'
    && action !== 'preflight-topic-candidate'
    && action !== 'record-topic-attempt'
  ) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_task_routing_action' });
  }

  // For topic continuation actions (`preflight-topic-candidate`, `record-topic-attempt`),
  // a one-time `settlementToken` issued when `run --mode topic` passed owner/steward auth
  // allows the in-flight CLI to finish preflight/settlement even if a later turn arrived.
  const isTopicContinuation = action === 'preflight-topic-candidate' || action === 'record-topic-attempt';
  const rawSettlementToken = typeof body?.settlementToken === 'string' && body.settlementToken.trim()
    ? body.settlementToken.trim()
    : undefined;
  const continuationRecordId = typeof body?.recordId === 'string' ? body.recordId.trim() : '';
  let verifiedBySettlementToken = false;

  if (isTopicContinuation && rawSettlementToken !== undefined) {
    if (!continuationRecordId || !verifyTopicSettlementToken(continuationRecordId, ds.session.sessionId, rawSettlementToken)) {
      return jsonRes(res, 403, { ok: false, error: 'invalid_settlement_token' });
    }
    if (ds.session.vcMeetingReceiver) {
      return jsonRes(res, 403, { ok: false, error: 'assign_forbidden_receiver' });
    }
    if (ds.session.assistantOwnerOpenId) {
      return jsonRes(res, 403, { ok: false, error: 'assign_forbidden_assistant' });
    }
    if (sessionTransportDisabled(ds)) {
      return jsonRes(res, 403, { ok: false, error: 'assign_forbidden_no_transport' });
    }
    verifiedBySettlementToken = true;
  }

  const botCfg = getBot(cachedLarkAppId).config;
  const authDecision = verifiedBySettlementToken
    ? { ok: true as const, callerKind: 'owner_turn' as const, turnId: ds.managedTurnOrigin?.turnId }
    : authorizeTaskRoutingSessionAction({
        action: action as TaskRoutingSessionAction,
        larkAppId: ds.larkAppId,
        chatId: ds.chatId,
        chatType: ds.chatType,
        scope: ds.scope,
        session: ds.session,
        steward: resolveStewardChat(ds.larkAppId, botCfg.steward),
        transportDisabled: sessionTransportDisabled(ds),
        turnId: ds.managedTurnOrigin?.turnId,
        liveTrustedCaller: ds.managedTurnOrigin?.trustedCaller ?? undefined,
        activeInteractiveTurn: ds.activeInteractiveTurn,
        adminOpenIds: getDashboardAdminOpenIds(ds.larkAppId),
        canOperate: (openId, unionId) => canOperate(ds.larkAppId, ds.chatId, openId, unionId),
      });
  if (!authDecision.ok) {
    return jsonRes(res, authDecision.status, {
      ok: false,
      error: authDecision.error,
      detail: authDecision.detail,
    });
  }

  const dataDir = config.session.dataDir;
  const constraints = {
    ...(typeof body?.prefer === 'string' && body.prefer.trim() ? { prefer: body.prefer.trim() } : {}),
    ...(Array.isArray(body?.only)
      ? { only: body.only.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) }
      : {}),
    ...(Array.isArray(body?.exclude)
      ? { exclude: body.exclude.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) }
      : {}),
    ...(typeof body?.workingDir === 'string' && body.workingDir.trim() ? { workingDir: body.workingDir.trim() } : {}),
  };

  try {
    if (action === 'status') {
      const status = await getTaskRoutingStatus({ dataDir });
      return jsonRes(res, 200, { ok: true, ...status });
    }
    if (action === 'history') {
      const limit = typeof body?.limit === 'number' && Number.isInteger(body.limit) ? body.limit : 20;
      const botRef = typeof body?.botRef === 'string' && body.botRef.trim() ? body.botRef.trim() : undefined;
      const records = await listTaskRoutingHistory({ limit, botRef }, { dataDir });
      return jsonRes(res, 200, { ok: true, records });
    }
    if (action === 'recommend') {
      const task = typeof body?.task === 'string' ? body.task : '';
      const result = await recommendBotForTask(
        {
          task,
          constraints,
          noLlm: body?.noLlm === true,
          callerReason: typeof body?.reason === 'string' ? body.reason : undefined,
        },
        { dataDir },
      );
      return jsonRes(res, 200, { ok: true, ...result });
    }
    if (action === 'run') {
      if (!isTrustedHostIpcRequest(req) && !isolatedDispatchOutputSinkAllowed(ds)) {
        return jsonRes(res, 409, { ok: false, error: 'origin_not_sendable' });
      }
      const mode = body?.mode === 'topic' ? 'topic' : 'group';
      const task = typeof body?.task === 'string' ? body.task : '';
      const title = typeof body?.title === 'string' ? body.title : undefined;
      const workingDir = typeof body?.workingDir === 'string' ? body.workingDir : undefined;
      const chatId = typeof body?.chatId === 'string' ? body.chatId : undefined;
      const callerReason = typeof body?.reason === 'string' ? body.reason : undefined;

      if (mode === 'topic') {
        const planned = await recommendBotForTask(
          { task, constraints, noLlm: body?.noLlm === true, callerReason },
          { dataDir },
        );
        const now = Date.now();
        const id = `tr_${randomBytes(8).toString('hex')}`;
        const hasCandidates = planned.decision.fallbackOrder.length > 0;
        const record: TaskRoutingRecord = {
          id,
          createdAt: now,
          updatedAt: now,
          mode: 'topic',
          taskSummary: truncateTaskSummary(task),
          callerKind: authDecision.callerKind,
          callerAppId: ds.larkAppId,
          callerSessionId: ds.session.sessionId,
          ...(authDecision.turnId ? { callerTurnId: authDecision.turnId } : {}),
          constraints: planned.constraints,
          selectedAppId: planned.decision.selectedAppId,
          selectedName: planned.decision.selectedName,
          matcherKind: planned.decision.matcherKind,
          confidence: planned.decision.confidence,
          reason: planned.decision.reason,
          ...(planned.decision.fallbackFromMatcher ? { fallbackFromMatcher: planned.decision.fallbackFromMatcher } : {}),
          candidates: planned.decision.candidates,
          excluded: planned.decision.excluded,
          attempts: [],
          outcome: hasCandidates ? 'pending' : 'failed',
          ...(!hasCandidates ? { error: planned.decision.reason } : {}),
        };
        new TaskRoutingStore(dataDir).insertRecord(record);
        const settlementToken = hasCandidates
          ? issueTopicSettlementToken(id, ds.session.sessionId)
          : undefined;
        return jsonRes(res, 200, {
          ok: true,
          planned: true,
          record,
          decision: planned.decision,
          constraints: planned.constraints,
          ...(settlementToken ? { settlementToken } : {}),
        });
      }

      const outcome = await runTaskRouting(
        {
          mode: 'group',
          task,
          title,
          workingDir,
          chatId,
          constraints,
          noLlm: body?.noLlm === true,
          callerReason,
          callerKind: authDecision.callerKind,
          callerAppId: ds.larkAppId,
          callerSessionId: ds.session.sessionId,
          callerTurnId: authDecision.turnId,
        },
        { dataDir },
      );
      return jsonRes(res, 200, outcome);
    }

    if (action === 'preflight-topic-candidate') {
      if (!continuationRecordId) return jsonRes(res, 400, { ok: false, error: 'record_id_required' });
      const candidateAppId = typeof body?.candidateAppId === 'string' ? body.candidateAppId.trim() : '';
      if (!candidateAppId) return jsonRes(res, 400, { ok: false, error: 'candidate_app_id_required' });
      const store = new TaskRoutingStore(dataDir);
      const existing = store.getRecord(continuationRecordId);
      if (!existing || existing.mode !== 'topic' || existing.callerSessionId !== ds.session.sessionId) {
        return jsonRes(res, 404, { ok: false, error: 'routing_record_not_found' });
      }
      if (existing.outcome !== 'pending') {
        return jsonRes(res, 409, { ok: false, error: 'routing_record_already_settled' });
      }
      if (!verifiedBySettlementToken && existing.callerTurnId && existing.callerTurnId !== authDecision.turnId) {
        return jsonRes(res, 409, { ok: false, error: 'routing_record_turn_mismatch' });
      }
      if (!existing.candidates.some(c => c.larkAppId === candidateAppId)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_selected_bot' });
      }
      const check = await preflightTaskRoutingCandidate(
        { appId: candidateAppId, constraints: existing.constraints },
        { dataDir },
      );
      return jsonRes(res, 200, { ok: true, ...check });
    }

    // action === 'record-topic-attempt': atomically settle a pending topic record to a terminal outcome.
    if (!continuationRecordId) return jsonRes(res, 400, { ok: false, error: 'record_id_required' });
    const store = new TaskRoutingStore(dataDir);
    const existing = store.getRecord(continuationRecordId);
    if (!existing || existing.mode !== 'topic' || existing.callerSessionId !== ds.session.sessionId) {
      return jsonRes(res, 404, { ok: false, error: 'routing_record_not_found' });
    }
    if (existing.outcome !== 'pending') {
      return jsonRes(res, 409, { ok: false, error: 'routing_record_already_settled' });
    }
    if (!verifiedBySettlementToken && existing.callerTurnId && existing.callerTurnId !== authDecision.turnId) {
      return jsonRes(res, 409, { ok: false, error: 'routing_record_turn_mismatch' });
    }

    // Strictly require a terminal outcome (never accept 'pending' or garbage).
    const terminalOutcomes: ReadonlySet<string> = new Set(['dispatched', 'fallback_dispatched', 'failed']);
    if (typeof body?.outcome !== 'string' || !terminalOutcomes.has(body.outcome)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_settlement_outcome' });
    }
    const terminalOutcome = body.outcome as Exclude<TaskRoutingOutcome, 'pending'>;

    const candidateById = new Map(existing.candidates.map(c => [c.larkAppId, c]));
    let selectedAppIdPatch: string | null | undefined;
    let selectedNamePatch: string | null | undefined;
    if (terminalOutcome === 'dispatched' || terminalOutcome === 'fallback_dispatched') {
      if (typeof body?.selectedAppId !== 'string' || !candidateById.has(body.selectedAppId)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_selected_bot' });
      }
      selectedAppIdPatch = body.selectedAppId;
      // Authoritatively derive display name from planned candidates; never trust client-forged name.
      selectedNamePatch = candidateById.get(body.selectedAppId)!.name;
    } else if (typeof body?.selectedAppId === 'string') {
      if (!candidateById.has(body.selectedAppId)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_selected_bot' });
      }
      selectedAppIdPatch = body.selectedAppId;
      selectedNamePatch = candidateById.get(body.selectedAppId)!.name;
    } else if (body?.selectedAppId === null) {
      selectedAppIdPatch = null;
      selectedNamePatch = null;
    }

    const allowedAttemptOutcomes: ReadonlySet<string> = new Set(['dispatched', 'failed', 'skipped']);
    const attempts = Array.isArray(body?.attempts)
      ? body.attempts
        .filter((item): item is Record<string, unknown> => (
          !!item
          && typeof item === 'object'
          && !Array.isArray(item)
          && typeof (item as Record<string, unknown>).appId === 'string'
          && candidateById.has((item as Record<string, unknown>).appId as string)
          && typeof (item as Record<string, unknown>).outcome === 'string'
          && allowedAttemptOutcomes.has((item as Record<string, unknown>).outcome as string)
        ))
        .slice(0, 32)
        .map((item): TaskRoutingAttempt => {
          const appId = item.appId as string;
          const cand = candidateById.get(appId)!;
          return {
            appId,
            name: cand.name,
            outcome: item.outcome as TaskRoutingAttempt['outcome'],
            reason: typeof item.reason === 'string' ? item.reason.slice(0, 500) : '',
            at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : Date.now(),
            ...(typeof item.chatId === 'string' ? { chatId: item.chatId } : {}),
            ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}),
            ...(typeof item.rootMessageId === 'string' ? { rootMessageId: item.rootMessageId } : {}),
          };
        })
      : undefined;

    const settledRes = settleTaskRoutingRecord(
      continuationRecordId,
      {
        ...(selectedAppIdPatch !== undefined ? { selectedAppId: selectedAppIdPatch } : {}),
        ...(selectedNamePatch !== undefined ? { selectedName: selectedNamePatch } : {}),
        ...(attempts ? { attempts } : {}),
        outcome: terminalOutcome,
        ...(typeof body?.targetChatId === 'string' || body?.targetChatId === null
          ? { targetChatId: body.targetChatId }
          : {}),
        ...(typeof body?.targetRootMessageId === 'string' || body?.targetRootMessageId === null
          ? { targetRootMessageId: body.targetRootMessageId }
          : {}),
        ...(typeof body?.error === 'string' || body?.error === null ? { error: body.error } : {}),
      },
      { store },
    );
    if (!settledRes.settled) {
      return jsonRes(res, 409, { ok: false, error: 'routing_record_already_settled' });
    }
    topicSettlementTokens.delete(continuationRecordId);
    return jsonRes(res, 200, { ok: true, record: settledRes.record });
  } catch (error) {
    if (error instanceof TaskRoutingError) {
      return jsonRes(res, error.status, { ok: false, error: error.code, detail: error.message });
    }
    return jsonRes(res, 500, {
      ok: false,
      error: 'task_routing_failed',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
});

/** `botmux board …`：会话内 CLI，用本会话轮换的 capability 鉴权（同 /project）。 */
ipcRoute('POST', '/api/sessions/:sessionId/decision-board', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req, DECISION_BOARD_BODY_MAX_BYTES).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'session_bot_mismatch' });
  // 个人助理模式：看板按 bot 汇总，不按主人隔离，助理会话不开放。
  if (ds.session.assistantOwnerOpenId) return jsonRes(res, 403, { ok: false, error: 'decision_board_unavailable_in_assistant_mode' });
  const service = decisionBoardService;
  if (!service) return jsonRes(res, 503, { ok: false, error: 'decision_board_unavailable' });
  try {
    const result = await service.cli((body ?? {}) as BoardCliRequest, { sessionId: ds.session.sessionId });
    return jsonRes(res, 200, { ok: true, ...result });
  } catch (error) {
    const mapped = boardErrorStatus(error);
    return jsonRes(res, mapped.status, { ok: false, error: mapped.error, message: mapped.message });
  }
});

/** `botmux superagent …`：会话内 CLI，用本会话轮换的 capability 鉴权（同 /decision-board）。 */
ipcRoute('POST', '/api/sessions/:sessionId/superagent', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req, SUPERAGENT_IPC_MAX_BYTES).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'session_bot_mismatch' });
  if (ds.session.assistantOwnerOpenId) return jsonRes(res, 403, { ok: false, error: 'superagent_unavailable_in_assistant_mode' });
  const service = superAgentService;
  if (!service) return jsonRes(res, 503, { ok: false, error: 'superagent_unavailable' });
  const callerOpenId = ds.managedTurnOrigin?.turnId
    ? currentGatewayCallerOpenId(ds, ds.managedTurnOrigin.turnId)
    : undefined;
  try {
    const result = await service.handleCli((body ?? {}) as unknown as SuperAgentCliRequest, {
      sessionId: ds.session.sessionId,
      larkAppId: ds.larkAppId,
      chatId: ds.chatId,
      ...(ds.session.chatType ? { chatType: ds.session.chatType } : {}),
      ...(ds.scope ?? ds.session.scope ? { scope: ds.scope ?? ds.session.scope } : {}),
      ...(ds.session.rootMessageId ? { rootMessageId: ds.session.rootMessageId } : {}),
      ...(ds.session.ownerOpenId ? { ownerOpenId: ds.session.ownerOpenId } : {}),
      ...(callerOpenId ? { callerOpenId } : {}),
      ...(ds.managedTurnOrigin?.turnId ? { turnId: ds.managedTurnOrigin.turnId } : {}),
      ...(ds.workingDir || ds.session.workingDir ? { workingDir: ds.workingDir || ds.session.workingDir } : {}),
    });
    return jsonRes(res, 200, { ok: true, ...result });
  } catch (error) {
    const mapped = superAgentErrorStatus(error);
    return jsonRes(res, mapped.status, { ok: false, error: mapped.error, message: mapped.message });
  }
});

/** 跨 daemon Worker 投递（host HMAC 鉴权，由同机 Router daemon 调用）。 */
ipcRoute('POST', SUPERAGENT_WORKER_DELIVER_ROUTE, async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<SuperAgentWorkerDeliverPayload>(req, SUPERAGENT_IPC_MAX_BYTES).catch(() => undefined);
  if (!body || !body.workerChatId || (!body.workerThreadRoot && !body.workerSessionId) || !body.prompt) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_worker_deliver_payload' });
  }
  const service = superAgentService;
  if (!service) return jsonRes(res, 503, { ok: false, error: 'superagent_unavailable' });
  try {
    const result = await service.handleWorkerDeliver(body);
    return jsonRes(res, 200, { ok: true, ...result });
  } catch (error) {
    const mapped = superAgentErrorStatus(error);
    return jsonRes(res, mapped.status, { ok: false, error: mapped.error, message: mapped.message });
  }
});

/** 跨 daemon Worker 回传给 Router（relay / handback，host HMAC 鉴权）。 */
ipcRoute('POST', SUPERAGENT_ROUTER_CALLBACK_ROUTE, async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<SuperAgentRouterCallbackPayload>(req, SUPERAGENT_IPC_MAX_BYTES).catch(() => undefined);
  if (!body || !body.routerAppId || (body.kind !== 'relay' && body.kind !== 'handback')) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_router_callback_payload' });
  }
  const service = superAgentService;
  if (!service) return jsonRes(res, 503, { ok: false, error: 'superagent_unavailable' });
  try {
    const result = await service.handleRouterCallback(body);
    return jsonRes(res, 200, { ok: true, ...result });
  } catch (error) {
    const mapped = superAgentErrorStatus(error);
    return jsonRes(res, mapped.status, { ok: false, error: mapped.error, message: mapped.message });
  }
});

/** 通用外部渠道入站路由（host HMAC 鉴权，由本机 Dashboard `/api/superagent/external/inbound` 转发）。 */
ipcRoute('POST', SUPERAGENT_EXTERNAL_INBOUND_ROUTE, async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<SuperAgentExternalInboundPayload>(req, SUPERAGENT_IPC_MAX_BYTES).catch(() => undefined);
  if (!body || !body.externalChatId || !body.externalThreadId) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_external_inbound_payload' });
  }
  const service = superAgentService;
  if (!service) return jsonRes(res, 503, { ok: false, error: 'superagent_unavailable' });
  try {
    const result = await service.handleExternalInbound(body);
    return jsonRes(res, 200, { ok: true, ...result });
  } catch (error) {
    const mapped = superAgentErrorStatus(error);
    return jsonRes(res, mapped.status, { ok: false, error: mapped.error, message: mapped.message });
  }
});

function boardUploadHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  if (typeof raw !== 'string' || !raw) return undefined;
  try { return decodeURIComponent(raw); } catch { return undefined; }
}

/** 请求里没读的正文丢掉（不断开连接），让调用方还能收到报错。 */
function drainRequest(req: IncomingMessage): void {
  req.once('error', () => {});
  req.resume();
}

/**
 * `botmux board attach` 的说明页 / 视频：正文是文件原始字节，流式写进暂存区，返回暂存 id 由随后的 attach 引用。
 * 鉴权和 /decision-board 一样（capability 放在请求头里），在读正文之前做完。
 */
ipcRoute('POST', '/api/sessions/:sessionId/decision-board/upload', async (req, res, params) => {
  const H = BOARD_UPLOAD_HEADERS;
  const attempt = Number(req.headers[H.dispatchAttempt]);
  const claim: Record<string, unknown> = {
    originCapability: req.headers[H.capability],
    originTurnId: req.headers[H.turnId],
    ...(Number.isSafeInteger(attempt) && attempt > 0 ? { originDispatchAttempt: attempt } : {}),
  };
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, claim);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'session_bot_mismatch' });
  // 个人助理模式：看板按 bot 汇总，不按主人隔离，助理会话不开放。
  if (ds.session.assistantOwnerOpenId) return jsonRes(res, 403, { ok: false, error: 'decision_board_unavailable_in_assistant_mode' });
  const service = decisionBoardService;
  if (!service) return jsonRes(res, 503, { ok: false, error: 'decision_board_unavailable' });
  const mime = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  const name = boardUploadHeader(req, H.name) ?? '';
  if (!isBoardExplainerMime(mime)) {
    drainRequest(req);
    return jsonRes(res, 400, { ok: false, error: 'unsupported_file', message: '图文说明只支持 .html 说明页和 .mp4 / .webm 视频' });
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > boardExplainerMaxBytes(mime)) {
    drainRequest(req);
    return jsonRes(res, 413, { ok: false, error: 'file_too_large', message: boardExplainerTooLargeText(mime, name || mime) });
  }
  try {
    const result = await service.stageExplainer({ ref: boardUploadHeader(req, H.ref), name, mime, body: req }, { sessionId: ds.session.sessionId });
    return jsonRes(res, 200, { ok: true, ...result });
  } catch (error) {
    if (!req.readableEnded) drainRequest(req);
    const mapped = boardErrorStatus(error);
    return jsonRes(res, mapped.status, { ok: false, error: mapped.error, message: mapped.message });
  }
});

function decisionBoardAuthor(raw: unknown): string | null {
  return typeof raw === 'string' && DECISION_BOARD_AUTHOR_RE.test(raw) ? raw : null;
}

function decisionBoardSeq(raw: string): number | null {
  return /^\d{1,9}$/.test(raw) ? Number(raw) : null;
}

/** 以下 Dashboard 路由走 host HMAC（外层默认闸）；提交人身份由 Dashboard 按请求身份填好。 */
function decisionBoardRoute(method: string, path: string,
  handler: (service: DecisionBoardService, req: IncomingMessage, res: ServerResponse, params: Record<string, string>) => Promise<void> | void): void {
  ipcRoute(method, path, async (req, res, params) => {
    const service = decisionBoardService;
    if (!service) return jsonRes(res, 503, { ok: false, error: 'decision_board_unavailable' });
    try {
      await handler(service, req, res, params);
    } catch (error) {
      const mapped = boardErrorStatus(error);
      if (!res.headersSent) jsonRes(res, mapped.status, { ok: false, error: mapped.error, message: mapped.message });
      else res.destroy();
    }
  });
}

let projectCardRuntimeObserver: ((chatId: string) => void) | null = null;
export function setProjectCardRuntimeObserver(observer: ((chatId: string) => void) | null): void {
  projectCardRuntimeObserver = observer;
}

/**
 * 本机其他 daemon 记下本轮结果、举手或会话关联变化时按群通知项目主控刷新置顶卡（host HMAC）。
 */
ipcRoute('POST', '/api/project-card/task-event', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req, 4096).catch(() => undefined);
  const chatId = typeof body?.chatId === 'string' && /^oc_[A-Za-z0-9_-]{1,128}$/.test(body.chatId) ? body.chatId : null;
  if (!chatId) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  projectCardRuntimeObserver?.(chatId);
  return jsonRes(res, 200, { ok: true });
});

/**
 * 本机其他 daemon 记下本轮结果或举手时按群通知管家（host HMAC）。只带群 ID，管家自己重新读状态。
 * 不放在 /api/decision-board 下：Dashboard 不转发它。
 */
ipcRoute('POST', '/api/steward/task-event', async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBody<Record<string, unknown>>(req, 4096).catch(() => undefined);
  const chatId = typeof body?.chatId === 'string' && /^oc_[A-Za-z0-9_-]{1,128}$/.test(body.chatId) ? body.chatId : null;
  if (!chatId) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  decisionBoardService?.noteTaskEvent(chatId);
  return jsonRes(res, 200, { ok: true });
});

decisionBoardRoute('GET', '/api/decision-board/meta', (service, _req, res) => {
  jsonRes(res, 200, { ok: true, ...service.meta() });
});

decisionBoardRoute('GET', '/api/decision-board', async (service, req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  const author = decisionBoardAuthor(url.searchParams.get('author'));
  if (!author) return jsonRes(res, 400, { ok: false, error: 'invalid_author' });
  const viewRaw = url.searchParams.get('view');
  const view = viewRaw === 'decide' || viewRaw === 'active' || viewRaw === 'all' ? viewRaw : 'decide';
  const query = url.searchParams.get('q')?.slice(0, 200) ?? undefined;
  jsonRes(res, 200, { ok: true, view, ...await service.listView(view, author, query) });
});

decisionBoardRoute('GET', '/api/decision-board/guide', (service, _req, res) => {
  jsonRes(res, 200, { ok: true, ...service.guide() });
});

decisionBoardRoute('GET', '/api/decision-board/items/:seq', async (service, req, res, params) => {
  const seq = decisionBoardSeq(params.seq);
  const author = decisionBoardAuthor(new URL(req.url!, 'http://localhost').searchParams.get('author'));
  if (seq === null || !author) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  jsonRes(res, 200, { ok: true, ...await service.detailView(seq, author) });
});

decisionBoardRoute('POST', '/api/decision-board/items/:seq/seen', (service, _req, res, params) => {
  const seq = decisionBoardSeq(params.seq);
  if (seq === null) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  service.markSeen(seq);
  jsonRes(res, 200, { ok: true });
});

decisionBoardRoute('POST', '/api/decision-board/items/:seq/close-in-chat', async (service, req, res, params) => {
  const seq = decisionBoardSeq(params.seq);
  const body = await readJsonBody<Record<string, unknown>>(req, 4096).catch(() => undefined);
  const submitter = decisionBoardAuthor(body?.submitter);
  if (seq === null || !submitter || body?.confirmed !== true || !Number.isSafeInteger(body.baseRev)
    || (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.trim().length > 200))
    || (body.closeChildren !== undefined && typeof body.closeChildren !== 'boolean')) {
    return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  }
  const result = service.closeInChat(seq, body.baseRev as number, submitter, {
    ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    ...(typeof body.closeChildren === 'boolean' ? { closeChildren: body.closeChildren } : {}),
  });
  await service.cardsIdle();
  jsonRes(res, 200, { ok: true, ...result });
});

decisionBoardRoute('POST', '/api/decision-board/items/:seq/draft', async (service, req, res, params) => {
  const seq = decisionBoardSeq(params.seq);
  const body = await readJsonBody<Record<string, unknown>>(req, 1024 * 1024).catch(() => undefined);
  const author = decisionBoardAuthor(body?.author);
  if (seq === null || !body || !author) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  jsonRes(res, 200, { ok: true, ...service.putDraft(seq, author, body) });
});

decisionBoardRoute('POST', '/api/decision-board/files', async (service, req, res) => {
  const body = await readJsonBody<Record<string, unknown>>(req, DECISION_BOARD_BODY_MAX_BYTES).catch(() => undefined);
  if (!body || !decisionBoardAuthor(body.author)) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  jsonRes(res, 200, { ok: true, ...service.upload(body.image) });
});

/**
 * 图文说明的响应：HTML 带 CSP sandbox（不跑脚本、不透明源、拦掉外链），视频按 Range 分段回。
 * Dashboard 转发时会自己再套一遍同样的 CSP，不依赖这里。
 *
 * 视频不管带没带 Range，一次最多回 BOARD_VIDEO_RANGE_CHUNK：没带或写错时按 `bytes=0-` 回第一块 206，
 * 调用方（浏览器 / Dashboard）按 Content-Range 接着要。文件被截成空的或读不到时回 404，不在发出响应头之后再出错。
 */
function sendBoardExplainer(req: IncomingMessage, res: ServerResponse, found: { file: { mime: string }; path: string }): void {
  let size: number;
  try { size = statSync(found.path).size; } catch { return jsonRes(res, 404, { ok: false, error: 'file_not_found' }); }
  if (size === 0) return jsonRes(res, 404, { ok: false, error: 'file_not_found' });
  const common = { 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' };
  if (boardFileKind(found.file.mime) === 'html') {
    let data: Buffer;
    try { data = readFileSync(found.path); } catch { return jsonRes(res, 404, { ok: false, error: 'file_not_found' }); }
    res.writeHead(200, {
      ...common,
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(data.length),
      'content-security-policy': BOARD_HTML_CSP,
      'referrer-policy': 'no-referrer',
    });
    res.end(data);
    return;
  }
  const asked = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  let range = parseByteRange(asked, size, BOARD_VIDEO_RANGE_CHUNK);
  if (range.kind === 'none') range = parseByteRange('bytes=0-', size, BOARD_VIDEO_RANGE_CHUNK);
  if (range.kind !== 'range') {
    res.writeHead(416, { 'content-type': found.file.mime, 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' });
    res.end();
    return;
  }
  const { start, end } = range;
  let stream: ReturnType<typeof createReadStream>;
  try { stream = createReadStream(found.path, { start, end }); } catch { return jsonRes(res, 404, { ok: false, error: 'file_not_found' }); }
  res.writeHead(206, {
    ...common,
    'content-type': found.file.mime,
    'accept-ranges': 'bytes',
    'content-length': String(end - start + 1),
    'content-range': `bytes ${start}-${end}/${size}`,
  });
  // 播放器拖进度条会中途断开请求：res 提前关闭时 pipe 只解绑、不关源流，不手动 destroy 就会留下打开的文件描述符和已读进缓冲的数据。
  res.once('close', () => stream.destroy());
  stream.on('error', () => res.destroy()).pipe(res);
}

decisionBoardRoute('GET', '/api/decision-board/files/:id', (service, req, res, params) => {
  if (!/^[A-Za-z0-9]{8,40}$/.test(params.id)) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  const info = service.fileInfo(params.id);
  if (info && boardFileKind(info.file.mime) !== 'image' && boardFileKind(info.file.mime) !== undefined) {
    return sendBoardExplainer(req, res, info);
  }
  const found = service.readFile(params.id);
  if (!found) return jsonRes(res, 404, { ok: false, error: 'file_not_found' });
  res.writeHead(200, {
    'content-type': found.file.mime,
    'content-length': String(found.data.length),
    'cache-control': 'private, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  });
  res.end(found.data);
});

decisionBoardRoute('POST', '/api/decision-board/submit', async (service, req, res) => {
  const body = await readJsonBody<Record<string, unknown>>(req, 1024 * 1024).catch(() => undefined);
  const author = decisionBoardAuthor(body?.author);
  const items = Array.isArray(body?.items) ? body!.items : null;
  if (!body || !author || !items || typeof body.nonce !== 'string') return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  const parsedItems: Array<{ seq: number; draftUpdatedAt: number }> = [];
  for (const raw of items) {
    const it = raw as { seq?: unknown; draftUpdatedAt?: unknown };
    if (typeof it?.seq !== 'number' || !Number.isSafeInteger(it.seq) || typeof it.draftUpdatedAt !== 'number') {
      return jsonRes(res, 400, { ok: false, error: 'bad_request' });
    }
    parsedItems.push({ seq: it.seq, draftUpdatedAt: it.draftUpdatedAt });
  }
  const authorName = typeof body.authorName === 'string' ? body.authorName.trim().slice(0, 80) : undefined;
  const submitter = decisionBoardAuthor(body.submitter) ?? undefined;
  const result = await service.submit({
    author, ...(submitter ? { submitter } : {}), ...(authorName ? { authorName } : {}), nonce: body.nonce, items: parsedItems,
  });
  jsonRes(res, 200, { ok: true, ...result });
});

decisionBoardRoute('POST', '/api/decision-board/batches/:id/redeliver', async (service, _req, res, params) => {
  const id = decisionBoardSeq(params.id);
  if (id === null) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  jsonRes(res, 200, { ok: true, ...(await service.redeliver(id)) });
});

/**
 * 本机外部客户端（`botmux owner-board`）：列出 / 读一项 / 提交一项决定。只走 host HMAC（外层默认闸，
 * 这里再核一次），Dashboard 不转发这组路由；字段见 decision-board/owner-api.ts。
 */
function ownerBoardRoute(method: string, path: string,
  handler: (service: DecisionBoardService, req: IncomingMessage, res: ServerResponse, params: Record<string, string>) => Promise<void> | void): void {
  decisionBoardRoute(method, path, async (service, req, res, params) => {
    if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
    await handler(service, req, res, params);
  });
}

ownerBoardRoute('GET', '/api/decision-board/owner/items', (service, req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  const states = parseOwnerBoardStates(url.searchParams.get('state'));
  if (!states) return jsonRes(res, 400, { ok: false, error: 'invalid_state', message: `状态只能是 ${BOARD_STATES.join(' / ')} 或 all` });
  const query = url.searchParams.get('q')?.slice(0, 200) || undefined;
  jsonRes(res, 200, { ok: true, ...service.ownerList(states, query) });
});

ownerBoardRoute('GET', '/api/decision-board/owner/items/:seq', (service, _req, res, params) => {
  const seq = decisionBoardSeq(params.seq);
  if (seq === null) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  jsonRes(res, 200, { ok: true, ...service.ownerDetail(seq) });
});

ownerBoardRoute('POST', '/api/decision-board/owner/items/:seq/decide', async (service, req, res, params) => {
  const seq = decisionBoardSeq(params.seq);
  const body = await readJsonBody<Record<string, unknown>>(req, 256 * 1024).catch(() => undefined);
  if (seq === null || !body || typeof body !== 'object' || Array.isArray(body)) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  jsonRes(res, 200, { ok: true, ...await service.ownerDecide({
    seq, askKey: body.askKey, choice: body.choice, text: body.text, requestId: body.requestId,
  }) });
});

/** Trusted Dashboard creates or refreshes the one pinned pre-project guide. */
ipcRoute('POST', '/api/project-groups/:chatId/ensure-onboarding-card', async (req, res, params) => {
  const chatId = decodeURIComponent(params.chatId);
  if (!/^oc_[A-Za-z0-9_-]{1,128}$/.test(chatId)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  }
  const mode = readGroupCollaborationMode(config.session.dataDir, chatId);
  if (mode?.mode !== 'project' || mode.coordinatorAppId !== cachedLarkAppId) {
    return jsonRes(res, 409, { ok: false, error: 'project_coordinator_mismatch' });
  }
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => undefined);
  const coordinatorName = typeof body?.coordinatorName === 'string' ? body.coordinatorName.trim().slice(0, 80) : '';
  const workerNames = Array.isArray(body?.workerNames)
    ? body.workerNames.filter((name): name is string => typeof name === 'string')
      .map(name => name.trim().slice(0, 80)).filter(Boolean).slice(0, 64)
    : [];
  if (!coordinatorName) return jsonRes(res, 400, { ok: false, error: 'coordinator_name_required' });
  try {
    const card = await projectCoordinator.ensureOnboardingCard({
      dataDir: config.session.dataDir, chatId, larkAppId: cachedLarkAppId,
    }, { coordinatorName, workerNames });
    return jsonRes(res, 200, { ok: true, card });
  } catch (error) {
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(error) });
  }
});

/** Trusted Dashboard unpins and forgets the guide when project mode is disabled
 * or ownership moves to another coordinator. */
ipcRoute('POST', '/api/project-groups/:chatId/clear-onboarding-card', async (_req, res, params) => {
  const chatId = decodeURIComponent(params.chatId);
  if (!/^oc_[A-Za-z0-9_-]{1,128}$/.test(chatId)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  }
  const mode = readGroupCollaborationMode(config.session.dataDir, chatId);
  if (!mode?.onboardingCard) return jsonRes(res, 200, { ok: true, cleared: false });
  if (mode.onboardingCard.larkAppId !== cachedLarkAppId) {
    return jsonRes(res, 409, { ok: false, error: 'project_onboarding_coordinator_mismatch' });
  }
  try {
    const cleared = await projectCoordinator.clearOnboardingCard({
      dataDir: config.session.dataDir, chatId, larkAppId: cachedLarkAppId,
    });
    return jsonRes(res, 200, { ok: true, cleared });
  } catch (error) {
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(error) });
  }
});

/** Trusted Dashboard refresh after a group-level card presentation change. */
ipcRoute('POST', '/api/project-groups/:chatId/refresh-card', async (_req, res, params) => {
  const chatId = decodeURIComponent(params.chatId);
  if (!/^oc_[A-Za-z0-9_-]{1,128}$/.test(chatId)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  }
  const mode = readGroupCollaborationMode(config.session.dataDir, chatId);
  if (mode?.mode !== 'project' || mode.coordinatorAppId !== cachedLarkAppId) {
    return jsonRes(res, 409, { ok: false, error: 'project_coordinator_mismatch' });
  }
  const project = readProjectGroup(config.session.dataDir, chatId);
  if (!project) return jsonRes(res, 404, { ok: false, error: 'project_not_found' });
  if (project.larkAppId !== cachedLarkAppId) {
    return jsonRes(res, 409, { ok: false, error: 'project_coordinator_mismatch' });
  }
  try {
    const refreshed = await projectCoordinator.run({
      dataDir: config.session.dataDir,
      chatId,
      larkAppId: cachedLarkAppId,
      coordinatorSessionId: project.coordinatorSessionId,
      cardPublication: 'repost',
    }, { action: 'refresh' });
    return jsonRes(res, 200, { ok: true, project: refreshed });
  } catch (error) {
    return jsonRes(res, 502, {
      ok: false,
      error: ipcErrorText(error),
    });
  }
});

/** Explicit control plane for one authorization-inheriting long-running task lease. The
 * rotating current-turn capability binds every action to the calling session
 * and turn; the daemon owns all persisted state and timers. */
ipcRoute('POST', '/api/sessions/:sessionId/continuation', async (req, res, params) => {
  type ContinuationRequestBody = {
    action?: unknown;
    readonly?: unknown; // accepted as a deprecated compatibility hint
    ttlMs?: unknown;
    maxContinuations?: unknown;
  } & Record<string, unknown>;
  const body = await readJsonBody<ContinuationRequestBody>(req)
    .catch(() => ({} as ContinuationRequestBody));
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  const turnId = typeof body.originTurnId === 'string' ? body.originTurnId : undefined;
  if (!turnId || ds.managedTurnOrigin?.turnId !== turnId) {
    return jsonRes(res, 409, { ok: false, error: 'active_turn_required' });
  }
  if (!ensureReadonlyTaskContinuationAttached(ds)) {
    return jsonRes(res, 409, { ok: false, error: 'continuation_unavailable' });
  }
  try {
    let state;
    if (body.action === 'start') {
      if (!turnId.startsWith('om_') || ds.managedTurnOrigin?.dispatchAttempt !== undefined) {
        return jsonRes(res, 409, { ok: false, error: 'ordinary_user_turn_required' });
      }
      if (body.ttlMs !== undefined
        && (typeof body.ttlMs !== 'number' || !Number.isSafeInteger(body.ttlMs) || body.ttlMs <= 0)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_ttl_ms' });
      }
      if (body.maxContinuations !== undefined
        && (typeof body.maxContinuations !== 'number'
          || !Number.isSafeInteger(body.maxContinuations)
          || body.maxContinuations <= 0)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_max_continuations' });
      }
      const generation = ds.workerGeneration;
      const proof = ds.taskContinuationRpcProof;
      const inheritedAuthority = ds.activeInteractiveTurn;
      if (!inheritedAuthority || inheritedAuthority.turnId !== turnId
        || inheritedAuthority.caller.requestLarkAppId !== ds.larkAppId
        || inheritedAuthority.caller.senderType !== 'user') {
        return jsonRes(res, 409, { ok: false, error: 'continuation_authority_required' });
      }
      if (!ds.worker || ds.worker.killed || ds.worker.connected === false
        || ds.workerReady !== true
        || !Number.isSafeInteger(generation) || (generation ?? 0) <= 0
        || ds.session.workerGeneration !== generation
        || proof?.workerGeneration !== generation) {
        return jsonRes(res, 409, { ok: false, error: 'continuation_rpc_required' });
      }
      state = startReadonlyTaskContinuation(ds.session, {
        turnId,
        workerGeneration: generation!,
        authorizationMode: 'inherited',
        startMode: 'explicit',
        trustedCaller: inheritedAuthority.caller,
        ...(inheritedAuthority.controller
          ? { trustedController: inheritedAuthority.controller }
          : {}),
        ...(typeof body.ttlMs === 'number' ? { ttlMs: body.ttlMs } : {}),
        ...(typeof body.maxContinuations === 'number'
          ? { maxContinuations: body.maxContinuations }
          : {}),
      });
    } else if (body.action === 'await-user') {
      const before = ds.session.readonlyTaskContinuation;
      state = awaitReadonlyTaskContinuationUser(ds.session, turnId);
      if (state === before || state?.status !== 'awaiting_user') {
        return jsonRes(res, 409, { ok: false, error: 'continuation_transition_rejected' });
      }
    } else if (body.action === 'cancel') {
      const before = ds.session.readonlyTaskContinuation;
      state = cancelReadonlyTaskContinuationExplicit(ds.session, turnId);
      if (state === before || state?.status !== 'cancelled') {
        return jsonRes(res, 409, { ok: false, error: 'continuation_transition_rejected' });
      }
    } else {
      return jsonRes(res, 400, { ok: false, error: 'invalid_action' });
    }
    return jsonRes(res, 200, { ok: true, state });
  } catch (err) {
    return jsonRes(res, 409, {
      ok: false,
      error: ipcErrorText(err),
    });
  }
});

/** Side-effect-free dispatch guard used before the CLI creates or writes a
 * topic. The registration route repeats this check on the host boundary. */
ipcRoute('POST', '/api/sessions/:sessionId/project-dispatch-policy', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  // Same isolated-caller output-sink rule as the dispatch write routes. This is
  // a direct dispatch's first daemon call (refuse before any effect) and the
  // origin fence it re-checks right before its own `/repo` prime write.
  if (!isTrustedHostIpcRequest(req) && !isolatedDispatchOutputSinkAllowed(ds)) {
    return jsonRes(res, 409, { ok: false, error: 'origin_not_sendable' });
  }
  const targetChatId = typeof body?.targetChatId === 'string' ? body.targetChatId.trim() : '';
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  const targetAppIds = Array.isArray(body?.targetAppIds)
    ? body.targetAppIds.filter((value): value is string => typeof value === 'string').map(value => value.trim()).filter(Boolean)
    : undefined;
  if (!/^oc_[A-Za-z0-9_-]{1,128}$/.test(targetChatId) || !targetAppIds) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_project_dispatch_policy_request' });
  }
  const groupMode = readGroupCollaborationMode(config.session.dataDir, ds.chatId);
  if (groupMode?.mode === 'project' && (ds.chatType !== 'group' || ds.scope !== 'chat')) {
    return jsonRes(res, 403, { ok: false, error: 'project_coordinator_chat_scope_required' });
  }
  const decision = evaluateProjectDispatchPolicy({
    config: groupMode,
    sourceAppId: ds.larkAppId,
    sourceChatId: ds.chatId,
    targetChatId,
    targetAppIds,
    hasLegacyBots: body?.hasLegacyBots === true,
    title,
    existingDispatch: body?.existingDispatch === true,
  });
  if (!decision.ok) return jsonRes(res, 403, decision);
  return jsonRes(res, 200, { ok: true, projectMode: decision.projectMode });
});

/** 会话内切换工作目录（角色切换专用）：硬校验角色库根 → 更新记录落盘（唯一事实源）
 *  → 活 worker 走「带 --resume 的进程重启、respawn 在新 cwd」，无活 worker 杀残留
 *  pane 让下条消息冷启动。
 *
 *  为什么是 respawn 而不是向活进程注入 /cd（旧实现）：CLI 的系统上下文（CLAUDE.md、
 *  记忆路径/索引）是开场按启动 cwd 注入一次的静态快照，/cd 只改 cwd 不重刷——注入
 *  切换后模型仍拿着旧角色的记忆索引读写（读旧索引、写错桶）。respawn 让「开场」在
 *  新 cwd 重新发生：新角色的 CLAUDE.md/记忆索引开场即注入，--resume 回放对话历史
 *  保留上下文（“换角色外壳、留对话内核”）。旧桶 transcript 由 claude-code 适配器的
 *  resume 预检 syncClaudeResumeTargetToCwd（worker.ts 每次 resume respawn、probe 之前
 *  把最新 <sid>.jsonl COPY 进新 cwd 的 project 目录，已在 master）接住，不会探空丢
 *  上下文。故本改动可独立部署，不硬依赖任何跨桶迁移专项 PR。
 *
 *  鉴权双路径（见 sessionCliIpcAuth）：trusted-host 签名或本会话 rotating
 *  capability；目录面由 validateRoleLibraryPath 硬校验承担（realpath 归一 +
 *  dev/ino 包含判断，角色库根之外一律拒）。
 *  不发话题消息（AI 自己发角色化确认）。 */
ipcRoute('POST', '/api/sessions/:sessionId/cd', async (req, res, params) => {
  const body = await readJsonBody<{ dir?: string } & Record<string, unknown>>(req)
    .catch(() => ({} as { dir?: string } & Record<string, unknown>));
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (isSessionTransferring(ds)) {
    return jsonRes(res, 409, { ok: false, error: 'session_transferring' });
  }
  // Adopt/observed 会话是收编的用户自有 pane——注入或冷重启都会打断用户自己的
  // 终端会话。与 /suspend、/restart、/slash 同款排除。
  if (ds.adoptedFrom || ds.initConfig?.adoptMode) {
    return jsonRes(res, 409, { ok: false, error: 'adopt_cd_unsupported' });
  }
  // Remote retirement (Riff AND Mojo) is intentionally refused without
  // prepare/commit, so a cold restart cannot follow a repin here. Reject
  // before validation/repin so the persisted cwd cannot drift from the
  // still-running remote lineage — mojo used to slip past the riff-only
  // guard, repin, and then killWorker's refusal left the live worker on the
  // old cwd while the route reported cold-restart (P1-a split brain).
  if (isRemoteBackendSession(ds)) {
    return jsonRes(res, 409, {
      ok: false,
      error: 'remote_cd_unsupported',
      message: t('cmd.cd.remote_unsupported', undefined, localeForBot(ds.larkAppId)),
    });
  }
  // A correlated restart is already in flight: its respawn was requested on the
  // OLD cwd, and joining it would not deliver the new one. Refuse BEFORE the
  // repin below so the record never points at a directory the CLI is not
  // moving to; the caller retries once the restart settles.
  if (isSessionRestartInFlight(ds)) {
    return jsonRes(res, 409, {
      ok: false,
      error: 'restart_in_progress',
      message: t('cmd.restart.busy', undefined, localeForBot(ds.larkAppId)),
    });
  }
  // ownAppId 收窄到本 bot 自己的角色库子树：不收窄就能切进别的 bot 的角色目录，
  // 下面 repinSessionWorkingDir 把 ds.workingDir 钉过去之后，那个 bot 的沙盒会话
  // 就拿到了对方整棵角色库的 readWrite（打穿 fs-policy 的跨 bot 隔离）。
  // 个人助理模式不支持角色系统：cwd 由 owner 决定，切角色等于切出 owner 子树。
  if (ds.session.assistantOwnerOpenId) {
    return jsonRes(res, 403, { ok: false, error: 'role_system_unavailable_in_assistant_mode' });
  }
  const v = validateRoleLibraryPath(body?.dir ?? '', undefined, ds.larkAppId);
  if (!v.ok) {
    const forbidden = v.error === 'outside_role_library' || v.error === 'outside_own_role_library';
    // own_role_library_missing：本 bot 的 `<角色库根>/<appId>` 不是真目录（存量用
    // 人类 slug 命名这一层，未按 deploy-runbook §8 迁移）。FAIL-CLOSED——不回落全局
    // 根（回落是 fail-open，会让存量部署继续能跨 bot 切并经 workingDir 拿 rw）。回
    // 409 + 迁移指引，让运营看得见查得到，而不是静默放行或静默拒绝。
    if (v.error === 'own_role_library_missing') {
      logger.warn(`[role] 角色库每-bot 目录名不是 appId（期望 ~/botmux-roles/${ds.larkAppId}）——`
        + 'role switch 已 fail-closed 拒绝，避免跨 bot 越权。按 docs/roles/deploy-runbook.md '
        + '§8「迁移：每-bot 目录名改为 appId」重命名该目录即恢复。');
      return jsonRes(res, 409, { ok: false, error: v.error });
    }
    return jsonRes(res, forbidden ? 403 : 400, { ok: false, error: v.error });
  }
  repinSessionWorkingDir(ds, v.resolvedPath);
  // ds.initConfig 与 repin 同步，且**无条件**（不只在 live-worker 分支里）：下次
  // forkWorker 用 initConfig 重建 init 消息，只在有活 worker 时更新的话，no-worker /
  // worker.killed 两条分支会留下「记录新、initConfig 旧」的分裂状态，冷启动把会话
  // 带回旧 cwd（= 旧角色，连记忆桶都是旧的）。codex review 抓出的既有 bug，与本 PR
  // 的收窄同一处理，顺手修掉。
  if (ds.initConfig) ds.initConfig.workingDir = v.resolvedPath;
  if (ds.worker && !ds.worker.killed) {
    // updateWorkingDir 随 restart 带给 worker：respawn 必须收敛到新目录，而不是
    // 陈旧的 lastInitConfig.workingDir（daemon 侧 initConfig 已在上面同步）。
    // 经 restart coordinator 发（与 /restart 同一条关联链路）：in-worker respawn 不会
    // 再发进程级 ready，只有带 attemptId 的 restart_result 才能放开 workerReady 栅栏，
    // 裸 restart 会让 fork/relay 永久 worker_busy（#1863）。已有重启在飞的情况在上面
    // 落盘之前就已 409 拒绝，这里必是新 attempt。
    const sessionId = params.sessionId;
    const restart = requestSessionRestart(ds, {
      source: 'cwd_move',
      notify: status => {
        if (status === 'failed' || status === 'timed_out') {
          logger.warn(`[restart] cwd-move respawn of ${sessionId} → ${v.resolvedPath} ${status}`);
        }
      },
    }, { updateWorkingDir: v.resolvedPath });
    // 上面已同步检查过 transferring，到这里之间没有 await，不可达；防御性兜底。
    if (!restart) return jsonRes(res, 409, { ok: false, error: 'session_transferring' });
    if (restart.startFailure) {
      // send() 抛异常：worker 进程实际上已经不可达（管道已断），但 above 的
      // repinSessionWorkingDir 已经把记录改成了新目录——绝不能留下「记录新、
      // 进程仍在旧目录」的分裂状态。杀掉 worker 让下一条消息冷启动进新目录。
      killWorker(ds);
      return jsonRes(res, 200, { ok: true, mode: 'cold-restart', dir: v.resolvedPath });
    }
    return jsonRes(res, 200, { ok: true, mode: 'respawn-resume', dir: v.resolvedPath });
  }
  // Unconditional (no `ds.worker` guard), matching the IM `/cd` command handler
  // (src/core/command-handler.ts) — killWorker() already no-ops safely when there
  // is no live worker. That "no worker" branch is exactly what must run here for a
  // lazy-restored-after-daemon-restart or crash-stopped TmuxBackend/HerdrBackend/
  // ZellijBackend session: the persistent backing pane survives the worker's death
  // and still binds the OLD cwd, so it must be torn down via
  // destroyOrphanedBackingSession (called from inside killWorker) or the next
  // resume would silently reattach to it and ignore the just-repinned workingDir.
  killWorker(ds);
  jsonRes(res, 200, { ok: true, mode: 'cold-restart', dir: v.resolvedPath });
});

/** 解析 session（活跃优先，已关闭兜底）。活跃会话取 ds.session —— registry 与
 *  store 持有同一对象，改字段后 updateSession 即落盘。 */
function findSessionRecord(sessionId: string): Session | undefined {
  return findActiveBySessionId(sessionId)?.session ?? sessionStore.getSession(sessionId);
}

/** True when a session-bound IPC route must NOT touch Feishu: the owning bot is
 *  core-only (apiOnly) OR the session is an HTTP virtual chat. Central guard for
 *  every session-write route (chat-rename / write-link-card / resume-notice /
 *  locate / restart-notice …) — the daemon owns the authoritative bot config,
 *  so gating here catches the normal-bot-in-virtual-session case that
 *  getBotClient (which only throws for apiOnly) cannot. Accepts a live
 *  DaemonSession or a stored Session record. Never throws. */
function sessionTransportDisabled(s: { chatId?: string; larkAppId?: string }): boolean {
  const appId = s.larkAppId;
  let apiOnly = false;
  if (appId) { try { apiOnly = getBot(appId).config.apiOnly === true; } catch { /* unknown bot → not apiOnly */ } }
  return !larkTransportEnabled({ chatId: s.chatId ?? '', apiOnly });
}

/** Mutating IPC routes may only touch this daemon's own bot-partitioned store. */
function findOwnedSessionRecord(sessionId: string): Session | undefined {
  return findActiveBySessionId(sessionId)?.session ?? sessionStore.getOwnedSession(sessionId);
}

/**
 * 每个 GET /api/groups 请求建一个解析器。存储故障是全局性的（同一个未完成的
 * load() 对每个群都会再抛一次），若逐群重试，N 个会话群会串行各等满一次
 * busy_timeout——同步 map 里直接卡住事件循环几十秒并刷 N 条 warn。所以两类失败
 * 各自在本请求内熔断一次：
 *  - 注册表读取失败：无法分型，该请求内后续群全部降级为普通群（{}）；
 *  - 会话存储读取失败：仍给注册表摘要（时间/会话入口），只缺会话状态与
 *    会话侧的最近活跃时间，本请求内不再落库。熔断只管落库那一步：常驻会话
 *    在内存活跃表里时照常取到状态，不受影响。
 */
function makeSessionGroupBoardFields(): (chatId: string) => { sessionGroup?: true; sessionGroupMeta?: SessionGroupBoardMeta } {
  let registryFailed = false;
  let sessionLookupFailed = false;
  return (chatId: string) => {
    if (registryFailed) return {};
    let entry: ReturnType<typeof getSessionGroup>;
    try {
      // isSessionGroup / getSessionGroup 的 load() 内含 ensureDir→mkdirSync，
      // dataDir 不可写时同样会抛，必须整段在 try 里。
      if (!isSessionGroup(chatId)) return {};
      entry = getSessionGroup(chatId);
    } catch (err) {
      registryFailed = true;
      logger.warn(`[dashboard-ipc] session-group registry unavailable; chats degrade to regular groups for this request: ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
    if (!entry) return { sessionGroup: true };
    let session: Session | undefined;
    // 与 findOwnedSessionRecord 同序：内存活跃表优先（不碰数据库），未命中才落库。
    if (entry.lastSessionId) session = findActiveBySessionId(entry.lastSessionId)?.session;
    if (entry.lastSessionId && !session && !sessionLookupFailed) {
      try {
        session = sessionStore.getOwnedSession(entry.lastSessionId);
      } catch (err) {
        sessionLookupFailed = true;
        logger.warn(`[dashboard-ipc] session lookup unavailable for session groups; serving registry-only summaries for this request (first error on ${entry.lastSessionId}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { sessionGroup: true, sessionGroupMeta: sessionGroupBoardMeta(entry, session) };
  };
}

/** Four-state async lookup with durable fallback (design A).
 *
 *  In-memory `asyncTriggerResults` lives only on the active DaemonSession and is
 *  lost on daemon restart / idle-suspend. To keep a poller from misreading an
 *  already-completed turn as `not_found`, this resolves against BOTH the live
 *  session and the on-disk stores:
 *   - completed (mem or disk)          → completed + output.content + finishedAt
 *   - pending in mem / session active  → running
 *   - session record closed, no output → failed (no_output; soft terminal —
 *                                         may be a real failure OR a caller close)
 *   - no session record AND no result  → not_found (never existed / invalid id)
 *
 *  Legacy `action`/`async` fields are still populated so existing webhook
 *  consumers keep working; new callers branch on `state`. */
function buildAsyncTriggerLookupResponse(
  sessionId: string,
  triggerId?: string,
  opts: { includeFailureDiagnostics?: boolean; recoverySession?: Session | null } = {},
): TriggerResponse {
  const ds = findActiveBySessionId(sessionId);
  const storedRaw = ds?.session ?? sessionStore.getSession(sessionId);
  const persistedRaw = asyncTriggerStore.lookup(sessionId, triggerId);

  // Cross-bot isolation (fail-closed / positive-proof) — see decideAsyncOwnership.
  // Both sessionStore.getSession() (cross-scans every bot's SQLite store) and
  // the async store (machine-wide shared dir) can surface another bot's data for
  // a sessionId routed to THIS daemon; keep only sources positively proven ours.
  const decision = decideAsyncOwnership({
    owner: cachedLarkAppId,
    liveDs: !!ds,
    storedOwner: storedRaw?.larkAppId,
    storedExists: !!storedRaw,
    persistedOwner: persistedRaw?.ownerLarkAppId,
    persistedExists: !!persistedRaw,
  });
  const stored = decision.keepStored ? storedRaw : undefined;
  let persisted = decision.keepPersisted ? persistedRaw : undefined;

  if (decision.foreignLeak) {
    return {
      ok: true,
      state: 'not_found',
      triggerId,
      errorCode: 'session_not_found',
      error: `no session record for: ${sessionId}`,
      message: 'no session found',
    };
  }

  const exactTriggerId = triggerId || ds?.latestAsyncTriggerId;
  if (ds && ds.larkAppId === cachedLarkAppId && exactTriggerId) {
    const pendingEntry = ds.asyncTriggerResults?.get(exactTriggerId);
    if (pendingEntry?.hostMemoryRejectedAt !== undefined) {
      const admission = settleFreshAsyncMemoryRejection(ds, exactTriggerId);
      if (admission) return admission;
    } else if (pendingEntry?.deferredLaunchFailedAt !== undefined) {
      const failed = settleAsyncDeferredLaunchFailure(ds, exactTriggerId);
      if (failed) return failed;
    }
  }

  const recoverReceipt = (receipt: ReturnType<typeof asyncTriggerStore.lookup>) => {
    const liveResult = receipt && ds?.asyncTriggerResults?.get(receipt.triggerId);
    if (liveResult && liveResult.status !== 'pending') return receipt;
    try {
      return recoverAsyncCompletion(sessionId, cachedLarkAppId, receipt,
        () => opts.recoverySession === undefined ? stored : opts.recoverySession ?? undefined);
    } catch (err) {
      logger.warn(`[dashboard-ipc] async result repair deferred for session=${sessionId}: ${ipcErrorText(err)}`);
      return receipt;
    }
  };

  // HTTP steer-group restart insurance (options.steer; codex-app turn/steer): a
  // superseded member parked behind its successor carries a durable
  // `steerParkedBy` chain. Normally the live daemon fans the group's real final
  // out in-memory; if it restarted in the superseded→real-final window, walk
  // the chain to the first terminal successor and mirror that outcome back onto
  // this turn (completed carries the merged ANSWER, no usage; failed mirrors the
  // terminal evidence). A chain that still ends pending keeps the turn `running`.
  if (persisted?.result.status === 'pending' && persisted.result.steerParkedBy) {
    const owner = persisted.ownerLarkAppId ?? cachedLarkAppId ?? '';
    const terminal = asyncTriggerStore.followSteerParkedChain(sessionId, persisted.result.steerParkedBy,
      (id, turn) => recoverReceipt(asyncTriggerStore.lookup(id, turn)));
    if (terminal && owner && (!terminal.ownerLarkAppId || terminal.ownerLarkAppId === owner)) {
      const r = terminal.result;
      const at = (r.status === 'completed' ? r.completedAt : r.status === 'interrupted' ? r.interruptedAt : r.failedAt) ?? Date.now();
      try {
        if (r.status === 'completed') {
          asyncTriggerStore.recordCompleted(sessionId, persisted.triggerId, r.content ?? '', at, owner);
        } else if (r.status === 'interrupted') {
          asyncTriggerStore.recordInterruptedStrict(sessionId, persisted.triggerId, at, owner);
        } else if (r.reason === 'turn_terminal' && r.terminalErrorCode) {
          asyncTriggerStore.recordTerminalFailureStrict(sessionId, persisted.triggerId, at, owner, r.terminalErrorCode);
        } else {
          asyncTriggerStore.recordFailedStrict(sessionId, persisted.triggerId, at, owner, 'dispatch_unknown');
        }
        persisted = asyncTriggerStore.lookup(sessionId, persisted.triggerId);
      } catch (err) {
        // Mirror writes use the strict/durable tier and can throw on EIO or an
        // owner mismatch. Never 500 the poll: the parked record stays pending,
        // this response falls through to `running`, and the next poll retries
        // the mirror once storage recovers (same fail-soft shape as the
        // postBarrierFault convergence below).
        logger.warn(
          `steer-park chain mirror failed for session=${sessionId} `
          + `trigger=${(persisted?.triggerId ?? 'unknown').substring(0, 8)}: ${ipcErrorText(err)}`,
        );
      }
    }
  }

  const memTriggerId = triggerId || ds?.latestAsyncTriggerId;
  const memResult = ds && memTriggerId ? ds.asyncTriggerResults?.get(memTriggerId) : undefined;

  if (!memTriggerId || memTriggerId === persisted?.triggerId) persisted = recoverReceipt(persisted);

  // Best-effort poll-side convergence for the double-fault turn (codex #818 P1-8):
  // the CONTRACT is that a double-fault returns 5xx and the caller retries with the
  // same key (that retry path is the authoritative recovery). This block is only a
  // bonus for a client that happens to poll first — if this turn is flagged
  // postBarrierFault (post-barrier throw AND the durable terminalize then threw),
  // nothing dispatched and no durable result exists, yet a live shared worker keeps
  // `liveActive` true so resolveAsyncTriggerState would otherwise report `running`.
  // Re-attempt the strict terminalize opportunistically; a persistent EIO simply
  // falls through to `running` and is converged by a same-key retry or boot reconcile.
  if (ds && memTriggerId) {
    const faultEntry = ds.idempotentAsyncTurns?.get(memTriggerId);
    if (faultEntry?.postBarrierFault) {
      // COMPLETED-WINS (codex #818 P1-8 race): the AUTHORITATIVE decision is
      // recordFailedStrict's IN-LOCK outcome (no TOCTOU). A pre-read fast-path
      // avoids the write when already visibly completed; else the in-lock return
      // (`already_completed` vs `written_failed`) decides. Never terminalize over a
      // completion that landed after the pre-read.
      const durable = asyncTriggerStore.lookup(sessionId, memTriggerId);
      const ownedCompleted = durable?.result.status === 'completed'
        && durable.ownerLarkAppId === faultEntry.ownerLarkAppId;
      if (ownedCompleted) {
        ds.idempotentAsyncTurns?.delete(memTriggerId);
        // fall through to normal resolution → reports completed.
      } else {
        try {
          const outcome = asyncTriggerStore.recordFailedStrict(sessionId, memTriggerId, Date.now(), faultEntry.ownerLarkAppId, 'dispatch_unknown');
          ds.idempotentAsyncTurns?.delete(memTriggerId);
          if (outcome === 'written_failed') {
            ds.asyncTriggerResults?.delete(memTriggerId);
            return {
              ok: true, state: 'failed', triggerId: memTriggerId,
              target: { kind: 'turn', sessionId, chatId: ds.chatId ?? stored?.chatId },
              errorCode: 'no_output',
              error: 'previous dispatch was interrupted with unknown outcome; not re-run (at-most-once)',
              message: 'async trigger terminated without output',
            };
          }
          // outcome === 'already_completed': a completion was seen under the lock —
          // fall through to normal resolution (which reports the completed result).
        } catch {
          // Genuine I/O failure — leave the flag for the next poll / retry / boot
          // reconcile; fall through to `running` rather than a phantom terminal.
        }
      }
    }
  }

  const capacityTurnId = memTriggerId ?? persisted?.triggerId;
  const hasTerminalResult = [memResult, persisted?.result].some(result => result && result.status !== 'pending');
  const capacityTerminal = cachedLarkAppId && capacityTurnId && stored?.executionCapacity && !hasTerminalResult
    && (memResult?.status === 'pending' || persisted?.result.status === 'pending')
    ? executionCapacityTerminalForTurn(cachedLarkAppId, sessionId, capacityTurnId) : undefined;
  const resolved = resolveAsyncTriggerState({
    sessionId,
    liveActive: !!ds,
    chatId: ds?.chatId ?? stored?.chatId,
    memResult: memResult ? {
      status: memResult.status,
      content: memResult.content,
      completedAt: memResult.completedAt,
      failedAt: memResult.failedAt,
      errorCode: memResult.errorCode,
      terminalErrorCode: memResult.terminalErrorCode,
      terminalErrorDetail: memResult.terminalErrorDetail,
      terminalScreenTail: memResult.terminalScreenTail,
      usage: memResult.usage,
      interruptedAt: memResult.interruptedAt,
    } : undefined,
    memTriggerId: memResult ? memTriggerId : undefined,
    ...(opts.includeFailureDiagnostics ? { includeFailureDiagnostics: true } : {}),
    persisted,
    storedStatus: stored ? (stored.status === 'closed' ? 'closed' : 'open') : undefined,
    closedAt: stored?.closedAt,
    requestedTriggerId: triggerId,
    capacityTerminal,
  });

  // Form C: attach the read-only web-terminal URL ONLY in core-only mode, and
  // only when a LIVE worker terminal exists (workerPort bound + view capability
  // minted). Core-only is the single-tenant loopback path where trigger-result
  // is a public (no-HMAC) route and riff's in-sandbox runner polls it to open
  // the visible CLI TUI. Gating on BOTMUX_CORE_ONLY keeps this OFF the normal/
  // mixed fleet: there trigger-result is HMAC-gated, but we still must not widen
  // the token surface by minting a terminal read-capability into a poll response
  // that historically carried none (the dashboard mints view/write tokens only
  // on explicit /write-link request). buildTerminalUrl carries ?viewToken=
  // inline; the write token is never included. Closed/restored sessions have no
  // live worker terminal, so no stale URL is ever advertised.
  if (isCoreOnlyProcess() && ds && ds.workerPort && ds.workerViewToken) {
    resolved.readOnlyUrl = buildTerminalUrl(ds, { viewScope: 'worker' });
    resolved.viewToken = ds.workerViewToken;
  }
  return resolved;
}

/** Async IPC entrypoints refresh the canonical primary checkpoint before the
 * synchronous recovery walk. A coordinator/read failure degrades to the old
 * receipt without touching local SQLite as a substitute primary authority. */
async function buildAsyncTriggerLookupResponseWithRecovery(
  sessionId: string,
  triggerId?: string,
  opts: { includeFailureDiagnostics?: boolean } = {},
): Promise<TriggerResponse> {
  const candidate = asyncTriggerStore.lookup(sessionId, triggerId);
  const needsRecovery = candidate?.ownerLarkAppId === cachedLarkAppId
    && (asyncTriggerStore.canRecoverCompletion(candidate.result)
      || (candidate.result.status === 'pending' && !!candidate.result.steerParkedBy));
  if (!needsRecovery) return buildAsyncTriggerLookupResponse(sessionId, triggerId, opts);

  const ds = findActiveBySessionId(sessionId);
  const stored = ds?.session ?? sessionStore.getSession(sessionId);
  let recoverySession: Session | undefined;
  try {
    recoverySession = await resolveAsyncCompletionSession(stored, cachedLarkAppId);
  } catch (err) {
    logger.warn(`[dashboard-ipc] async result repair deferred for session=${sessionId}: ${ipcErrorText(err)}`);
  }
  return buildAsyncTriggerLookupResponse(sessionId, triggerId, {
    ...opts, recoverySession: recoverySession ?? null,
  });
}

const workflowRecoveryInFlight = new Map<string, Promise<void>>();

/** The draft service polls synchronously under its file lock. Kick the same
 * canonical recovery in the background instead of awaiting inside that lock;
 * a later poll resolves the repaired durable receipt. */
function scheduleWorkflowAsyncRecovery(sessionId: string, triggerId: string): void {
  const key = JSON.stringify([cachedLarkAppId, sessionId, triggerId]);
  if (workflowRecoveryInFlight.has(key)) return;
  const pending = (async () => {
    try {
      await buildAsyncTriggerLookupResponseWithRecovery(sessionId, triggerId, { includeFailureDiagnostics: true });
    } catch (err) {
      logger.warn(`[dashboard-ipc] workflow async result repair deferred for session=${sessionId}: ${ipcErrorText(err)}`);
    }
  })().finally(() => {
    if (workflowRecoveryInFlight.get(key) === pending) workflowRecoveryInFlight.delete(key);
  });
  workflowRecoveryInFlight.set(key, pending);
}

// 看板放置：dashboard 看板视图拖拽卡片后持久化列 + 列内排序位置。
// 改完广播 session.update，所有打开的 dashboard 实时同步。
ipcRoute('POST', '/api/sessions/:sessionId/board', async (req, res, params) => {
  const body = await readJsonBodyOrBadJson<{ column?: unknown; position?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const column = normalizeKanbanColumn(body.column);
  const position = normalizeKanbanPosition(body.position);
  if (!column && position === null) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  const session = findOwnedSessionRecord(params.sessionId);
  if (!session) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const larkAppId = session.larkAppId || cachedLarkAppId;
  if (!larkAppId) return jsonRes(res, 503, { ok: false, error: 'bot_not_found' });
  return withBotTurnAdmission(larkAppId, async () => {
  const currentSession = findSessionRecord(params.sessionId);
  if (!currentSession) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  // 待办池(queued)会话被拖到「进行中」= 激活：把暂存内容当首轮发给 CLI 开跑。
  // activateQueuedSession 内部会清 queued + 把列设成 in_progress + forkWorker。
  const activeDs = findActiveBySessionId(params.sessionId);
  let activationTransferred = false;
  if (column === 'in_progress' && activeDs?.session.queued) {
    const activated = await activateQueuedSession(activeDs);
    if (!activated.ok) return jsonRes(res, 500, activated);
    activationTransferred = true;
  } else if (column) {
    currentSession.kanbanColumn = column;
    currentSession.kanbanColumnAt = Date.now();
  }
  if (position !== null) currentSession.kanbanPosition = position;
  try {
    sessionStore.updateSession(currentSession);
  } catch (err) {
    if (!activationTransferred) throw err;
    logger.error(
      `[dashboard] board metadata persistence failed after queued activation ownership transferred: `
      + `${ipcErrorText(err)}`,
    );
  }
  dashboardEventBus.publish({
    type: 'session.update',
    body: {
      sessionId: params.sessionId,
      // queued 一并下发：激活后 session.queued 已为 false，前端浅合并若不带这个字段
      // 会残留 queued=true（卡片仍显示「开始」、再点 409）。!!session.queued 始终反映现态。
      patch: {
        kanbanColumn: currentSession.kanbanColumn,
        kanbanColumnAt: currentSession.kanbanColumnAt,
        kanbanPosition: currentSession.kanbanPosition,
        queued: !!currentSession.queued,
      },
    },
  });
  jsonRes(res, 200, { ok: true });
  });
});

// Narrow CLI whiteboard binding mutation. Keeping this daemon-side avoids a
// short-lived `botmux whiteboard` process rewriting a stale whole Session row
// over a concurrent Codex App FIFO transition.
ipcRoute('POST', '/api/sessions/:sessionId/whiteboard', async (req, res, params) => {
  const body = await readJsonBodyOrBadJson<{ whiteboardId?: unknown; expectWhiteboardId?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const unbind = body.whiteboardId === null;
  const bindId = typeof body.whiteboardId === 'string' ? body.whiteboardId : '';
  const bind = !unbind
    && bindId.length > 0
    && bindId.length <= 256;
  if (!unbind && !bind) {
    return jsonRes(res, 400, { ok: false, error: 'bad_whiteboard_id' });
  }
  // Optional compare-and-set. Board deletion needs it: between the deleter's
  // snapshot and this request the daemon may have rebound the session
  // (`ensureSessionWhiteboard` mints a replacement as soon as the old board
  // leaves the index), and an unconditional clear would drop that new binding
  // and orphan the board the daemon just created.
  const hasExpect = body.expectWhiteboardId !== undefined;
  const expect = typeof body.expectWhiteboardId === 'string' ? body.expectWhiteboardId : undefined;
  if (hasExpect && expect === undefined) {
    return jsonRes(res, 400, { ok: false, error: 'bad_expect_whiteboard_id' });
  }
  const session = findSessionRecord(params.sessionId);
  if (!session) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const larkAppId = session.larkAppId || cachedLarkAppId;
  if (!larkAppId) return jsonRes(res, 503, { ok: false, error: 'bot_not_found' });
  return withBotTurnAdmission(larkAppId, async () => {
    const current = findSessionRecord(params.sessionId);
    if (!current) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
    // The same command a host applies offline (services/session-commands.ts);
    // here it runs on the daemon's own live row.
    const applied = applySessionRowCommand(current, {
      type: 'whiteboard',
      whiteboardId: unbind ? null : bindId,
      ...(expect !== undefined ? { expectWhiteboardId: expect } : {}),
    }, { now: new Date() });
    if (applied.outcome === 'refused') {
      return jsonRes(res, 409, {
        ok: false,
        error: 'whiteboard_changed',
        whiteboardId: current.whiteboardId ?? null,
      });
    }
    sessionStore.updateSession(current);
    jsonRes(res, 200, { ok: true, whiteboardId: current.whiteboardId ?? null });
  });
});

// 待办池会话「开始」：把 parked 会话激活（发首轮、起 CLI），与拖到「进行中」同义。
ipcRoute('POST', '/api/sessions/:sessionId/start', async (_req, res, params) => {
  const initial = findActiveBySessionId(params.sessionId);
  if (!initial) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  return withBotTurnAdmission(initial.larkAppId, async () => {
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  if (!ds.session.queued) return jsonRes(res, 409, { ok: false, error: 'not_queued' });
  const r = await activateQueuedSession(ds);
  if (!r.ok) return jsonRes(res, 500, r);
  dashboardEventBus.publish({
    type: 'session.update',
    body: {
      sessionId: params.sessionId,
      patch: { kanbanColumn: ds.session.kanbanColumn, queued: !!ds.session.queued },
    },
  });
  jsonRes(res, 200, { ok: true });
  });
});

// Dashboard「创建会话」spawn：在新建的群里为本 daemon 的 bot 拉起/暂存一条 chat-scope
// 会话。aggregator 建完群后按模式(一起开工/lead 分配)对每个目标 bot 的 daemon 调一次。
ipcRoute('POST', '/api/sessions/spawn', requireBoundBot(async (req, res) => {
  const activeSessions = getActiveSessionsRegistry();
  if (!activeSessions) return jsonRes(res, 503, { ok: false, error: 'registry_unavailable', accepted: false });
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json', accepted: false }); }
  const parsed = parseSpawnRequest(body);
  if (!parsed.ok) return jsonRes(res, 400, { ok: false, error: parsed.error, accepted: false });
  const postBanner = !!(body as any).postBanner;
  return withBotTurnAdmission(cachedLarkAppId, async () => {
  let attachments;
  try {
    attachments = materializeDashboardImages(cachedLarkAppId, parsed.value.images);
  } catch (err: any) {
    logger.error(`[createSession] failed to persist Dashboard images: ${err?.message ?? err}`);
    return jsonRes(res, 500, { ok: false, error: 'image_store_failed', accepted: false });
  }
  const r = await spawnDashboardSession(activeSessions, undefined, {
    larkAppId: cachedLarkAppId,
    chatId: parsed.value.chatId,
    content: parsed.value.content,
    column: parsed.value.column,
    role: parsed.value.role,
    coworkers: parsed.value.coworkers,
    attachments,
    title: parsed.value.title,
    postBanner,
    ownerOpenId: parsed.value.ownerOpenId,
    ownerUnionId: parsed.value.ownerUnionId,
  });
  if (!r.ok) {
    cleanupMaterializedDashboardImages(cachedLarkAppId, attachments);
    return jsonRes(res, r.error === 'session_exists' ? 409 : 500, r);
  }
  jsonRes(res, 200, r);
  });
}, NOT_BOUND_BODY.botNotFound));

// Local integrator: post a signed single-use card. The click, not this call,
// starts the turn, and the clicker — not the session owner — is the sender.
ipcRoute('POST', '/api/cards/click-turn', requireBoundBot(async (req, res) => {
  if (!cardClickTurnPoster) return jsonRes(res, 503, { ok: false, error: 'card_click_turn_unavailable' });
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  const result = await cardClickTurnPoster(cachedLarkAppId, body);
  if (!result.ok) return jsonRes(res, result.status, { ok: false, error: result.error });
  return jsonRes(res, 200, { ok: true, messageId: result.messageId, exp: result.exp });
}, NOT_BOUND_BODY.botNotFound));

function parseHeadlessCreateBody(body: unknown): {
  ok: true;
  value: {
    title?: string;
    workingDir?: string;
    model?: string;
    reasoningEffort?: HeadlessReasoningEffort;
  };
} | { ok: false; status: number; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'bad_request' };
  }
  const b = body as Record<string, unknown>;
  const out: {
    title?: string;
    workingDir?: string;
    model?: string;
    reasoningEffort?: HeadlessReasoningEffort;
  } = {};
  if (b.title !== undefined) {
    if (typeof b.title !== 'string' || !b.title.trim() || Array.from(b.title.trim()).length > 200) {
      return { ok: false, status: 400, error: 'invalid_title' };
    }
    out.title = b.title.trim();
  }
  if (b.workingDir !== undefined) {
    if (typeof b.workingDir !== 'string' || !b.workingDir.trim()) {
      return { ok: false, status: 400, error: 'invalid_working_dir' };
    }
    out.workingDir = b.workingDir.trim();
  }
  if (b.model !== undefined) {
    if (typeof b.model !== 'string' || !b.model.trim() || b.model.length > 200) {
      return { ok: false, status: 400, error: 'invalid_model' };
    }
    out.model = b.model.trim();
  }
  if (b.reasoningEffort !== undefined) {
    if (!isCodexReasoningEffort(b.reasoningEffort)) {
      return { ok: false, status: 400, error: 'invalid_reasoning_effort' };
    }
    out.reasoningEffort = b.reasoningEffort as HeadlessReasoningEffort;
  }
  return { ok: true, value: out };
}

function findHeadlessRecordForThisDaemon(idOrSessionId: string): HeadlessSessionRecord | null {
  const record = readHeadlessSession(idOrSessionId);
  if (!record || record.larkAppId !== cachedLarkAppId) return null;
  return record;
}

// bugfix-bot: the supervisor probes liveness (any HTTP answer proves the event
// loop turns) and hands grouped incidents to the selected bot's daemon. Same
// signed host-only boundary as headless invocations; the handler DMs only the
// bot owner and runs diagnosis through a separate core-only bot, so this
// bot's own turn admission is never consumed.
let bugfixIncidentHandler: import('../services/bugfix-bot/daemon-handler.js').BugfixIncidentHandler | null = null;
async function getBugfixIncidentHandler() {
  if (bugfixIncidentHandler) return bugfixIncidentHandler;
  const { BugfixIncidentHandler } = await import('../services/bugfix-bot/daemon-handler.js');
  const { ipcInvocationBackend } = await import('../services/model-proxy/backend.js');
  bugfixIncidentHandler = new BugfixIncidentHandler({
    selfAppId: () => cachedLarkAppId ?? undefined,
    readConfig: () => readGlobalConfig().bugfixBot,
    ownerOpenId: appId => getOwnerOpenId(appId),
    sendDm: async (appId, openId, text, uuid) => { await sendUserMessage(appId, openId, text, 'text', uuid); },
    invocationBackend: botAppId => ipcInvocationBackend(botAppId, config.session.dataDir),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    log: message => logger.info(message),
  });
  return bugfixIncidentHandler;
}
ipcRoute('GET', '/api/bugfix/ping', async (req, res) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  return jsonRes(res, 200, { ok: true, larkAppId: cachedLarkAppId ?? null });
});
ipcRoute('POST', '/api/bugfix/incidents', async (req, res) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'bot_not_found' });
  let body: unknown;
  try { body = await readJsonBody(req, 64 * 1024); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  const handler = await getBugfixIncidentHandler();
  const result = await handler.accept(body);
  return jsonRes(res, result.status, result.body);
});

// Uses the same signed host-CLI IPC boundary and bot admission gate as headless.
ipcRoute('GET', '/api/headless/invocations/capabilities', async (req, res) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'bot_not_found' });
  const { invocationCapabilityForBot } = await import('../services/constrained-invocation/daemon.js');
  return jsonRes(res, 200, { ok: true, capability: invocationCapabilityForBot(cachedLarkAppId) });
});
ipcRoute('POST', '/api/headless/invocations', async (req, res) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'bot_not_found' });
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  const { invocationServiceForBot } = await import('../services/constrained-invocation/daemon.js');
  return withBotTurnAdmission(cachedLarkAppId, async () => {
    try {
      const result = invocationServiceForBot(cachedLarkAppId!, true).start(body);
      return jsonRes(res, result.state === 'running' ? 202 : 200, { ok: true, result });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'invalid_invocation';
      return jsonRes(res, message === 'idempotency_conflict' ? 409 : 400, { ok: false, error: message });
    }
  });
});
ipcRoute('GET', '/api/headless/invocations/:requestId', async (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'bot_not_found' });
  const { invocationServiceForBot } = await import('../services/constrained-invocation/daemon.js');
  try {
    const result = invocationServiceForBot(cachedLarkAppId).get(params.requestId);
    return jsonRes(res, result ? 200 : 404, { ok: !!result, result });
  } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_invocation' }); }
});
ipcRoute('POST', '/api/headless/invocations/:requestId/cancel', async (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'bot_not_found' });
  const { invocationServiceForBot } = await import('../services/constrained-invocation/daemon.js');
  try {
    const result = await invocationServiceForBot(cachedLarkAppId).cancel(params.requestId);
    return jsonRes(res, result ? 200 : 404, { ok: !!result, result });
  } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_invocation' }); }
});

ipcRoute('GET', '/api/headless/sessions', requireBoundBot((_req, res) => {
  const sessions = new Map(sessionStore.listSessions().map(session => [session.sessionId, session]));
  const records = listHeadlessSessions()
    .filter(record => record.larkAppId === cachedLarkAppId)
    .map(record => {
      const session = sessions.get(record.sessionId);
      return {
        ...record,
        status: session?.status ?? 'missing',
        chatId: session?.chatId,
        rootMessageId: session?.rootMessageId,
      };
    });
  return jsonRes(res, 200, { ok: true, sessions: records });
}, NOT_BOUND_BODY.botNotFound));

ipcRoute('POST', '/api/headless/sessions', requireBoundBot(async (req, res) => {
  const activeSessions = getActiveSessionsRegistry();
  if (!activeSessions) return jsonRes(res, 503, { ok: false, error: 'registry_unavailable' });
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  const parsed = parseHeadlessCreateBody(body);
  if (!parsed.ok) return jsonRes(res, parsed.status, { ok: false, error: parsed.error });
  return withBotTurnAdmission(cachedLarkAppId, async () => {
    const r = await createHeadlessSession(activeSessions, undefined, {
      larkAppId: cachedLarkAppId,
      ...parsed.value,
    });
    return jsonRes(res, r.ok ? 200 : 400, r);
  });
}, NOT_BOUND_BODY.botNotFound));

ipcRoute('GET', '/api/headless/sessions/:sessionId', requireBoundBot((_req, res, params) => {
  const record = findHeadlessRecordForThisDaemon(params.sessionId);
  if (!record) return jsonRes(res, 404, { ok: false, error: 'headless_session_not_found' });
  const ds = findActiveBySessionId(record.sessionId);
  const session = ds?.session ?? sessionStore.getOwnedSession(record.sessionId);
  return jsonRes(res, 200, {
    ok: true,
    session: record,
    status: session?.status ?? 'missing',
    chatId: session?.chatId,
    rootMessageId: session?.rootMessageId,
  });
}, NOT_BOUND_BODY.botNotFound));

ipcRoute('POST', '/api/headless/sessions/:sessionId/publish', requireBoundBot(async (req, res, params) => {
  const record = findHeadlessRecordForThisDaemon(params.sessionId);
  if (!record) return jsonRes(res, 404, { ok: false, error: 'headless_session_not_found' });
  let body: Record<string, unknown>;
  try { body = await readJsonBody<Record<string, unknown>>(req); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  const targetChatId = typeof body.chatId === 'string' && body.chatId.trim()
    ? body.chatId.trim()
    : record.boundChatId ?? '';
  const rootMessageId = typeof body.rootMessageId === 'string' && body.rootMessageId.trim()
    ? body.rootMessageId.trim()
    : record.boundScope === 'thread' ? record.boundRootMessageId ?? '' : '';
  const triggerId = typeof body.triggerId === 'string' && body.triggerId.trim()
    ? body.triggerId.trim()
    : record.latestTriggerId;
  if (!triggerId) return jsonRes(res, 409, { ok: false, error: 'no_trigger' });
  if (!/^oc_[A-Za-z0-9_-]{1,128}$/.test(targetChatId)) {
    return jsonRes(res, 400, { ok: false, error: record.boundChatId ? 'invalid_chat_id' : 'chat_id_required' });
  }
  if (rootMessageId && !/^om_[A-Za-z0-9_-]{1,128}$/.test(rootMessageId)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_root_message_id' });
  }
  const result = await buildAsyncTriggerLookupResponseWithRecovery(record.sessionId, triggerId);
  if (result.state !== 'completed' || result.output?.content === undefined) {
    return jsonRes(res, 409, {
      ok: false,
      error: result.state === 'running' ? 'trigger_running' : 'result_not_available',
      result,
    });
  }
  try {
    const content = result.output.content;
    if (!content.trim()) {
      return jsonRes(res, 409, { ok: false, error: 'empty_result', result });
    }
    const messageId = rootMessageId
      ? await replyMessage(cachedLarkAppId, rootMessageId, content, 'text', true)
      : await sendMessage(cachedLarkAppId, targetChatId, content, 'text');
    const publishedAt = new Date().toISOString();
    let updated: HeadlessSessionRecord | null = null;
    let metadataWarning: string | undefined;
    try {
      updated = updateHeadlessSession(record.id, current => {
        current.lastPublishedAt = publishedAt;
        current.lastPublishedMessageId = messageId;
      });
    } catch (error) {
      metadataWarning = ipcErrorText(error);
      logger.warn(`[headless] publish metadata update failed for ${record.id}: ${metadataWarning}`);
    }
    const session = findOwnedSessionRecord(record.sessionId);
    if (session?.headless) {
      session.headless.lastPublishedAt = publishedAt;
      session.headless.lastPublishedMessageId = messageId;
      sessionStore.updateSession(session);
    }
    return jsonRes(res, 200, {
      ok: true,
      messageId,
      triggerId: result.triggerId,
      session: updated ?? record,
      ...(metadataWarning ? { metadataWarning } : {}),
    });
  } catch (error) {
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(error) });
  }
}, NOT_BOUND_BODY.botNotFound));

/** After a headless session moved into a chat / topic: the headless record
 *  and the session's own `headless` block say where it is bound now. */
function recordHeadlessBinding(
  record: HeadlessSessionRecord,
  bound: { boundAt: string; chatId: string; rootMessageId: string; scope: 'thread' | 'chat'; replayMessageId?: string },
): { updated: HeadlessSessionRecord | null; metadataWarning?: string } {
  let updated: HeadlessSessionRecord | null = null;
  let metadataWarning: string | undefined;
  try {
    updated = updateHeadlessSession(record.id, current => {
      current.boundAt = bound.boundAt;
      current.boundChatId = bound.chatId;
      current.boundRootMessageId = bound.rootMessageId;
      current.boundScope = bound.scope;
      if (bound.replayMessageId) {
        current.lastPublishedAt = bound.boundAt;
        current.lastPublishedMessageId = bound.replayMessageId;
      }
    });
  } catch (error) {
    metadataWarning = ipcErrorText(error);
    logger.warn(`[headless] bind metadata update failed for ${record.id}: ${metadataWarning}`);
  }
  const session = findOwnedSessionRecord(record.sessionId);
  if (session?.headless) {
    session.headless.boundAt = bound.boundAt;
    session.headless.boundChatId = bound.chatId;
    session.headless.boundRootMessageId = bound.rootMessageId;
    session.headless.boundScope = bound.scope;
    if (bound.replayMessageId) {
      session.headless.lastPublishedAt = bound.boundAt;
      session.headless.lastPublishedMessageId = bound.replayMessageId;
    }
    sessionStore.updateSession(session);
  }
  return { updated, ...(metadataWarning ? { metadataWarning } : {}) };
}

ipcRoute('POST', '/api/headless/sessions/:sessionId/bind', requireBoundBot(async (req, res, params) => {
  const record = findHeadlessRecordForThisDaemon(params.sessionId);
  if (!record) return jsonRes(res, 404, { ok: false, error: 'headless_session_not_found' });
  let body: Record<string, unknown>;
  try { body = await readJsonBody<Record<string, unknown>>(req); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  const targetChatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
  let rootMessageId = typeof body.rootMessageId === 'string' ? body.rootMessageId.trim() : '';
  const scope = body.scope === 'thread' ? 'thread' : body.scope === 'chat' ? 'chat' : undefined;
  const replay = body.replay === 'none' ? 'none' : 'latest';
  const triggerId = typeof body.triggerId === 'string' && body.triggerId.trim()
    ? body.triggerId.trim()
    : record.latestTriggerId;
  const title = typeof body.title === 'string' && body.title.trim()
    ? body.title.trim().slice(0, 200)
    : record.title;
  if (!/^oc_[A-Za-z0-9_-]{1,128}$/.test(targetChatId)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  }
  const targetScope = scope ?? 'thread';
  if (rootMessageId && !/^om_[A-Za-z0-9_-]{1,128}$/.test(rootMessageId)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_root_message_id' });
  }
  if (!rootMessageId && targetScope === 'chat') {
    return jsonRes(res, 400, { ok: false, error: 'root_message_id_required_for_chat_scope' });
  }
  let replayContent: string | undefined;
  let replayTriggerId: string | undefined;
  if (replay === 'latest') {
    if (!triggerId) return jsonRes(res, 409, { ok: false, error: 'no_trigger' });
    const latestResult = await buildAsyncTriggerLookupResponseWithRecovery(record.sessionId, triggerId);
    if (latestResult.state !== 'completed' || latestResult.output?.content === undefined) {
      return jsonRes(res, 409, {
        ok: false,
        error: latestResult.state === 'running' ? 'trigger_running' : 'result_not_available',
        result: latestResult,
      });
    }
    if (!latestResult.output.content.trim()) {
      return jsonRes(res, 409, { ok: false, error: 'empty_result', result: latestResult });
    }
    replayContent = latestResult.output.content;
    replayTriggerId = latestResult.triggerId;
  }
  let createdRootMessage = false;
  if (!rootMessageId) {
    try {
      rootMessageId = await sendMessage(cachedLarkAppId, targetChatId, title, 'text');
      createdRootMessage = true;
    } catch (error) {
      return jsonRes(res, 502, {
        ok: false,
        error: 'topic_create_failed',
        detail: ipcErrorText(error),
      });
    }
  }
  const result = await transferSession(record.sessionId, targetChatId, rootMessageId, 'group', targetScope, { importSource: 'bind' });
  if (!result.ok) {
    if (createdRootMessage) {
      deleteMessage(cachedLarkAppId, rootMessageId).catch(() => { /* best-effort cleanup */ });
    }
    return jsonRes(res, 409, { ok: false, error: result.error });
  }
  const boundAt = new Date().toISOString();
  let replayMessageId: string | undefined;
  let replayError: string | undefined;
  if (replayContent) {
    try {
      replayMessageId = targetScope === 'thread'
        ? await replyMessage(cachedLarkAppId, rootMessageId, replayContent, 'text', true)
        : await sendMessage(cachedLarkAppId, targetChatId, replayContent, 'text');
    } catch (error) {
      replayError = ipcErrorText(error);
      logger.warn(`[headless] replay failed after bind for ${record.id}: ${replayError}`);
    }
  }
  const { updated, metadataWarning } = recordHeadlessBinding(record, {
    boundAt, chatId: targetChatId, rootMessageId, scope: targetScope, ...(replayMessageId ? { replayMessageId } : {}),
  });
  return jsonRes(res, 200, {
    ok: true,
    sessionId: record.sessionId,
    rootMessageId,
    replayStatus: replayContent ? (replayMessageId ? 'published' : 'failed') : 'skipped',
    ...(replayMessageId ? { replayMessageId, replayTriggerId } : {}),
    ...(replayError ? { replayError } : {}),
    session: updated ?? record,
    ...(metadataWarning ? { metadataWarning } : {}),
  });
}, NOT_BOUND_BODY.botNotFound));

ipcRoute('POST', '/api/chat-reply-mode', requireBoundBot(async (req, res) => {
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, reason: 'invalid_json' }); }
  const chatId = typeof (body as any)?.chatId === 'string' ? (body as any).chatId.trim() : '';
  const mode = normalizeChatReplyMode(typeof (body as any)?.mode === 'string' ? (body as any).mode : undefined);
  if (!chatId) return jsonRes(res, 400, { ok: false, reason: 'chatId_required' });
  if (!mode) return jsonRes(res, 400, { ok: false, reason: 'invalid_mode' });
  const result = await setChatReplyMode(cachedLarkAppId, chatId, mode);
  if (!result.ok) return jsonRes(res, 500, { ok: false, reason: result.reason });
  jsonRes(res, 200, { ok: true, mode: result.mode });
}, { ok: false, reason: 'larkAppId_not_set' }));

// 会话历史（结构化飞书消息、游标分页、表情回应、合并转发展开、鉴权媒体代理）。
// 全部实现集中在 src/dashboard/session-history-structured.ts，这里只做薄路由挂载。
const sessionHistoryRouteDeps: SessionHistoryRouteDeps = {
  findSessionRecord: sessionId => findSessionRecord(sessionId),
  resolveAppId: session => session.larkAppId || cachedLarkAppId || undefined,
  isTransportEnabled: (session, appId) => {
    try {
      return larkTransportEnabled({ chatId: session.chatId, apiOnly: getBot(appId).config.apiOnly });
    } catch {
      return larkTransportEnabled({ chatId: session.chatId, apiOnly: false });
    }
  },
  readBotInfosRaw: () => {
    try {
      return JSON.parse(readFileSync(join(config.session.dataDir, 'bots-info.json'), 'utf8'));
    } catch {
      return undefined;
    }
  },
  getSelfIdentity: appId => {
    try {
      return getBot(appId);
    } catch {
      return undefined;
    }
  },
  errorText: err => ipcErrorText(err),
};

ipcRoute('POST', '/api/sessions/:sessionId/duty-publication', async (req, res, params) => {
  const body = await readJsonBody<Record<string, unknown>>(req, 16 * 1024).catch(() => undefined);
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  const turnId = body?.expectedTurnId;
  if (typeof turnId !== 'string' || !hasDutyPublishPermission(turnId)
    || (body?.originTurnId !== undefined && body.originTurnId !== turnId)
    || ds.managedTurnOrigin?.turnId !== turnId) {
    return jsonRes(res, 409, { ok: false, error: 'duty_publication_turn_mismatch' });
  }
  try {
    const { recordAgentGuidancePublication, recordAgentGuidancePublicationAttempt } = await import('../services/private-guidance.js');
    const op = body?.op ?? 'complete';
    const uuid = body?.uuid;
    if (typeof uuid !== 'string' || !/^duty_[0-9a-f]{32}$/.test(uuid)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_duty_publication_uuid' });
    }
    if (op === 'begin') {
      const textHash = body?.textHash;
      if (typeof textHash !== 'string' || !/^[0-9a-f]{64}$/.test(textHash)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_duty_publication_content' });
      }
      const result = recordAgentGuidancePublicationAttempt(config.session.dataDir, ds.session, turnId, {
        uuid, textHash, source: 'agent',
      });
      if (!result.found) return jsonRes(res, 404, { ok: false, error: 'duty_guidance_turn_not_found' });
      return jsonRes(res, 200, { ok: true, published: result.published });
    }
    if (op !== 'complete') return jsonRes(res, 400, { ok: false, error: 'invalid_duty_publication_op' });
    const recorded = recordAgentGuidancePublication(config.session.dataDir, ds.session, turnId, String(body?.messageId ?? ''), uuid);
    if (!recorded) return jsonRes(res, 404, { ok: false, error: 'duty_guidance_turn_not_found' });
    return jsonRes(res, 200, { ok: true });
  } catch (error) {
    return jsonRes(res, 400, { ok: false, error: ipcErrorText(error) });
  }
});

ipcRoute('POST', '/api/sessions/:sessionId/private-guidance', async (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { error: 'trusted_host_required' });
  const session = findOwnedSessionRecord(params.sessionId);
  if (!session || session.larkAppId !== cachedLarkAppId) return jsonRes(res, 404, { error: 'unknown_session' });
  const body = await readJsonBodyOrBadJson<{ operatorUnionId?: string }>(req, res, DASHBOARD_IMAGE_JSON_LIMIT);
  if (body === BAD_JSON) return;
  try {
    const { handlePrivateGuidance } = await import('../services/private-guidance-lark.js');
    const view = await handlePrivateGuidance(session, body, body?.operatorUnionId);
    return jsonRes(res, 200, view);
  } catch (err) { return jsonRes(res, 400, { error: ipcErrorText(err) }); }
});

ipcRoute('GET', '/api/sessions/:sessionId/history', (req, res, params) =>
  handleSessionHistoryGet(req, res, params.sessionId, sessionHistoryRouteDeps),
);

ipcRoute('GET', '/api/sessions/:sessionId/history/reactions', (req, res, params) =>
  handleSessionHistoryReactionsGet(req, res, params.sessionId, sessionHistoryRouteDeps),
);

ipcRoute('GET', '/api/sessions/:sessionId/history/:messageId/merge-forward', (req, res, params) =>
  handleSessionHistoryMergeForwardGet(req, res, params.sessionId, params.messageId, sessionHistoryRouteDeps),
);

ipcRoute('GET', '/api/sessions/:sessionId/media/:messageId/:resourceKey', async (req, res, params) => {
  if (params.messageId.startsWith('duty-image-')) {
    if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { error: 'trusted_host_required' });
    const session = findOwnedSessionRecord(params.sessionId);
    const { readGuidanceImage } = await import('../services/private-guidance.js');
    const image = session && readGuidanceImage(config.session.dataDir, session, params.messageId.slice('duty-image-'.length), params.resourceKey);
    if (!image) return jsonRes(res, 404, { error: 'image_not_found' });
    res.writeHead(200, { 'content-type': image.mimeType,
      ...(image.mimeType === 'application/octet-stream' ? { 'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(image.name) } : {}),
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
    res.end(image.bytes);
    return;
  }
  return handleSessionHistoryMediaGet(req, res, params.sessionId, params.messageId, params.resourceKey, sessionHistoryRouteDeps);
});

const daemonImUserBridgeForbiddenPorts = (req: IncomingMessage): Set<number> => {
  const ports = new Set<number>();
  if (typeof req.socket?.localPort === 'number' && req.socket.localPort > 0) ports.add(req.socket.localPort);
  for (const ds of getActiveSessionsRegistry()?.values() ?? []) {
    if (typeof ds.workerPort === 'number' && ds.workerPort > 0) ports.add(ds.workerPort);
  }
  return ports;
};

ipcRoute('GET', '/api/im-user-bridge/status', async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  await handleImUserBridgeStatusRequest(req, res, url, {
    findSessionRecord: findOwnedSessionRecord,
    defaultLarkAppId: () => cachedLarkAppId,
    forbiddenPorts: () => daemonImUserBridgeForbiddenPorts(req),
  });
});

ipcRoute('POST', '/api/im-user-bridge/members', async (req, res) => {
  await handleImUserBridgeMembersRequest(req, res, {
    findSessionRecord: findOwnedSessionRecord,
    defaultLarkAppId: () => cachedLarkAppId,
    forbiddenPorts: () => daemonImUserBridgeForbiddenPorts(req),
  });
});

ipcRoute('POST', '/api/sessions/:sessionId/send-as-user', async (req, res, params) => {
  await handleSendAsUserRequest(req, res, params.sessionId, {
    findSessionRecord: findOwnedSessionRecord,
    defaultLarkAppId: () => cachedLarkAppId,
    forbiddenPorts: () => daemonImUserBridgeForbiddenPorts(req),
  });
});

ipcRoute('POST', '/api/sessions/:sessionId/react-as-user', async (req, res, params) => {
  await handleReactAsUserRequest(req, res, params.sessionId, {
    findSessionRecord: findOwnedSessionRecord,
    defaultLarkAppId: () => cachedLarkAppId,
    forbiddenPorts: () => daemonImUserBridgeForbiddenPorts(req),
  });
});

// Authenticated host API; deliberately outside the core-only public allowlist.
ipcRoute('GET', '/api/sessions/:sessionId/trigger-registration', (req, res, params) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const keys = url.searchParams.getAll('turnIdempotencyKey');
  const result = readTurnRegistration(cachedLarkAppId, params.sessionId, keys.length === 1 ? keys[0] : null);
  jsonRes(res, result.status, result.body);
});

ipcRoute('GET', '/api/sessions/:sessionId/trigger-result', async (req, res, params) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const triggerId = url.searchParams.get('triggerId') ?? undefined;
  const result = await buildAsyncTriggerLookupResponseWithRecovery(params.sessionId, triggerId);
  // Four-state semantics: the query itself succeeds (HTTP 200) for every
  // resolved state including not_found. A rejected admission whose terminal
  // write is temporarily unavailable has no resolved state to publish.
  jsonRes(res, result.ok ? 200 : result.errorCode === 'trigger_failed' ? 500 : 400, result);
});

/**
 * The exact live execution a native gateway may act for: `triggerId` must be
 * the pending turn of an apiOnly HTTP virtual session of this core-only
 * service's own bot, running on the current worker generation under the live
 * managed origin.
 *
 * The ask projection and decisions built on this require trusted-host HMAC even
 * in core-only mode — never add these routes to the unauthenticated core-only
 * allowlist. Identity is asserted only by the authenticated gateway after its
 * own callback ACL, never by Desktop or a worker session capability.
 */
function currentNativeGatewayAskOrigin(
  sessionId: string,
  triggerId: string,
): { origin: NativeGatewayAskOrigin; appId: string; chatId: string } | undefined {
  const ds = findActiveBySessionId(sessionId);
  let apiOnly = false;
  try {
    apiOnly = !!cachedLarkAppId && getBot(cachedLarkAppId).config.apiOnly === true;
  } catch { /* fail closed */ }
  if (!isCoreOnlyProcess() || !apiOnly || !ds || ds.larkAppId !== cachedLarkAppId
    || ds.session.larkAppId !== cachedLarkAppId || !isHttpVirtualSession(ds.chatId)) {
    return;
  }
  const progress = projectCoreOnlyProgress(ds, triggerId);
  if (!progress) return;
  // A dispatch attempt is numbered per turn: it identifies this trigger's
  // execution only while the live managed origin is this very turn.
  const managedOrigin = ds.managedTurnOrigin;
  if (managedOrigin?.turnId !== triggerId) return;
  return {
    origin: {
      sessionId,
      turnId: triggerId,
      workerGeneration: progress.workerGeneration,
      dispatchAttempt: managedOrigin.dispatchAttempt,
    },
    appId: ds.larkAppId,
    chatId: ds.chatId,
  };
}

ipcRoute('GET', NATIVE_GATEWAY_ROUTE_PATTERNS.asks, (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const url = new URL(req.url ?? '/', 'http://localhost');
  const values = url.searchParams.getAll('triggerId');
  if (values.length !== 1 || url.searchParams.size !== 1 || !values[0] || values[0].length > 256) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_trigger_id' });
  }
  const current = currentNativeGatewayAskOrigin(params.sessionId, values[0]);
  res.setHeader('cache-control', 'no-store');
  const body: NativeGatewayAsksResponse = {
    ok: true,
    asks: current ? nativeGatewayAskSnapshots(current.origin, current.appId, current.chatId) : [],
  };
  return jsonRes(res, 200, body);
});

ipcRoute('POST', NATIVE_GATEWAY_ROUTE_PATTERNS.asks, async (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBodyOrBadJson<Record<string, unknown>>(req, res);
  if (body === BAD_JSON) return;
  const origin = body.origin as NativeGatewayAskOrigin | undefined;
  const current = currentNativeGatewayAskOrigin(params.sessionId, origin?.turnId ?? '');
  if (!current) return jsonRes(res, 409, { ok: false, error: 'stale_execution' });
  const outcome = nativeGatewayAskDecision(body, current.origin, current.appId, current.chatId);
  const answers = outcome === 'accepted' && body.action !== 'delivered' ? nativeGatewaySettledAnswers(body.askId) : undefined;
  const response: NativeGatewayAskCallbackResponse = { ok: true, outcome, ...(answers ? { answers } : {}) };
  return jsonRes(res, 200, response);
});

/** How long `botmux send` in a native gateway session waits for its gateway to settle a message. */
const NATIVE_GATEWAY_SEND_WAIT_MS = 55_000;

/**
 * The turn of a native gateway core's session that is running now: the last
 * turn its gateway dispatched (core/trigger-session.ts beginAsyncTrigger),
 * while that turn's result is still pending.
 *
 * Not the active interactive turn: a gateway session has no Lark owner, so its
 * turns carry no trusted caller and the core never records one — checking it
 * would refuse every send. projectCoreOnlyProgress falls back to the same rule
 * for such ownerless sessions.
 */
function liveNativeGatewaySendTurn(sessionId: string): string | undefined {
  const ds = findActiveBySessionId(sessionId);
  let apiOnly = false;
  try {
    apiOnly = !!cachedLarkAppId && getBot(cachedLarkAppId).config.apiOnly === true;
  } catch { /* fail closed */ }
  if (!isNativeGatewayCoreProcess() || !apiOnly || !ds || ds.larkAppId !== cachedLarkAppId
    || ds.session.larkAppId !== cachedLarkAppId || !isHttpVirtualSession(ds.chatId) || !ds.workerGeneration) {
    return undefined;
  }
  const turnId = ds.latestAsyncTriggerId;
  return turnId && ds.asyncTriggerResults?.get(turnId)?.status === 'pending' ? turnId : undefined;
}

/**
 * `botmux send` in a native gateway session (cli/native-gateway-send.ts): the
 * session's own CLI hands one message of its live turn to this core. Authority
 * is the session's rotating turn capability bound to the live turn (the same
 * as /api/asks); the turn the message belongs to is the live one, never one the
 * caller names. Answers how the gateway settled it, waiting up to
 * NATIVE_GATEWAY_SEND_WAIT_MS.
 */
ipcRoute('POST', NATIVE_GATEWAY_CLI_SEND_PATTERN, async (req, res, params) => {
  if (!isNativeGatewayCoreProcess()) return jsonRes(res, 404, { ok: false, error: 'not_found' });
  const body = await readJsonBodyOrBadJson<Record<string, unknown>>(req, res);
  if (body === BAD_JSON) return;
  const ds = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, ds, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  const turnId = liveNativeGatewaySendTurn(params.sessionId);
  if (!turnId) {
    return jsonRes(res, 409, { ok: false, error: 'turn_not_live' });
  }
  // As for asks (native-gateway-ask-dispatch.ts): the turn the caller froze at
  // its start can only refuse — a send from a turn that has ended is never
  // re-bound to the one live now. (The capability rotates per turn; a host
  // HMAC caller is not bound to a turn by it.) A dispatch attempt is compared
  // only while the core numbers this turn's attempts.
  const claimedTurnId = typeof body.originTurnId === 'string' && body.originTurnId ? body.originTurnId : undefined;
  const claimedAttempt = typeof body.originDispatchAttempt === 'number' ? body.originDispatchAttempt : undefined;
  const attemptHighWater = ds!.turnDispatchAttemptHighWater?.turnId === turnId
    ? ds!.turnDispatchAttemptHighWater.dispatchAttempt
    : undefined;
  if ((claimedTurnId !== undefined && claimedTurnId !== turnId)
    || (claimedAttempt !== undefined && attemptHighWater !== undefined && claimedAttempt !== attemptHighWater)) {
    return jsonRes(res, 409, { ok: false, error: 'turn_not_live' });
  }
  const kind = body.responseKind ?? 'progress';
  if (kind !== 'progress' && kind !== 'final' && kind !== 'auxiliary') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_response_kind' });
  }
  if (typeof body.text !== 'string') return jsonRes(res, 400, { ok: false, error: 'invalid_text' });
  const queued = enqueueNativeGatewaySend({ sessionId: params.sessionId, turnId, kind: kind as NativeGatewaySendKind, text: body.text });
  if (!queued.ok) return jsonRes(res, 409, { ok: false, error: queued.error });
  const outcome = await awaitNativeGatewaySend(params.sessionId, turnId, queued.id, NATIVE_GATEWAY_SEND_WAIT_MS);
  const response: NativeGatewayCliSendResponse = { ok: true, id: queued.id, outcome };
  return jsonRes(res, 200, response);
});

ipcRoute('GET', NATIVE_GATEWAY_ROUTE_PATTERNS.sends, (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const url = new URL(req.url ?? '/', 'http://localhost');
  const values = url.searchParams.getAll('triggerId');
  if (values.length !== 1 || url.searchParams.size !== 1 || !values[0] || values[0].length > 256) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_trigger_id' });
  }
  const live = liveNativeGatewaySendTurn(params.sessionId) === values[0];
  res.setHeader('cache-control', 'no-store');
  const body: NativeGatewaySendsResponse = {
    ok: true,
    sends: live ? pendingNativeGatewaySends(params.sessionId, values[0]) : [],
  };
  return jsonRes(res, 200, body);
});

ipcRoute('POST', NATIVE_GATEWAY_ROUTE_PATTERNS.sends, async (req, res, params) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBodyOrBadJson<Record<string, unknown>>(req, res);
  if (body === BAD_JSON) return;
  const outcome = body.outcome as NativeGatewaySendOutcome | undefined;
  const valid = typeof body.triggerId === 'string' && !!body.triggerId && body.triggerId.length <= 256
    && typeof body.id === 'string' && /^send_[0-9a-f-]{36}$/.test(body.id)
    && !!outcome && typeof outcome === 'object'
    && ((outcome.status === 'delivered' && (outcome.via === 'card' || outcome.via === 'message'))
      || (outcome.status === 'rejected' && ['rate_limited', 'send_failed', 'not_allowed'].includes(outcome.reason))
      || outcome.status === 'uncertain');
  if (!valid) return jsonRes(res, 400, { ok: false, error: 'invalid_settlement' });
  // Settled for the turn the gateway names: a message is only ever held under
  // its own turn, so a wrong name finds nothing.
  const settled = settleNativeGatewaySend(params.sessionId, body.triggerId as string, body.id as string, outcome!);
  const response: NativeGatewaySendSettleResponse = { ok: true, settled };
  return jsonRes(res, 200, response);
});

ipcRoute('GET', NATIVE_GATEWAY_ROUTE_PATTERNS.progress, (req, res, params) => {
  res.setHeader('cache-control', 'no-store');
  const ds = findActiveBySessionId(params.sessionId);
  const url = new URL(req.url ?? '/', 'http://localhost');
  const values = url.searchParams.getAll('triggerId');
  const triggerId = values.length === 1 ? values[0] : '';
  let apiOnly = false;
  try { apiOnly = !!cachedLarkAppId && getBot(cachedLarkAppId).config.apiOnly === true; } catch { /* fail closed */ }
  if (!apiOnly || !cachedLarkAppId || !ds || ds.larkAppId !== cachedLarkAppId
    || ds.session.larkAppId !== cachedLarkAppId || !isHttpVirtualSession(ds.chatId)) {
    return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  }
  if (!triggerId || triggerId.length > 256 || url.searchParams.size !== 1) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_trigger_id' });
  }
  const progress = projectCoreOnlyProgress(ds, triggerId);
  let usage: ReturnType<typeof getDaemonSessionUsageSnapshot> | undefined;
  if (progress) {
    try { usage = getDaemonSessionUsageSnapshot(ds); } catch { /* no observed usage */ }
  }
  // `usage` copies the card usage snapshot's context, cumulative tokens and
  // turn delta, in the shape CoreOnlyProgressUsage declares.
  const body: NativeGatewayProgressResponse = {
    ok: true,
    progress: progress
      ? {
        ...progress,
        ...(ds.activeModel ? { model: ds.activeModel } : {}),
        ...(usage
          ? { usage: { context: usage.context, tokens: usage.tokens, turnTokens: usage.turnTokens ?? null } }
          : {}),
      }
      : null,
  };
  return jsonRes(res, 200, body);
});

/** Native recipient reminders remain trusted-host only, like native gateway progress. */
ipcRoute('GET', NATIVE_GATEWAY_ROUTE_PATTERNS.reminderState, (req, res, params) => {
  res.setHeader('cache-control', 'no-store');
  const ds = findActiveBySessionId(params.sessionId);
  const url = new URL(req.url ?? '/', 'http://localhost');
  const values = url.searchParams.getAll('triggerId');
  const triggerId = values.length === 1 ? values[0] : '';
  let apiOnly = false;
  try { apiOnly = !!cachedLarkAppId && getBot(cachedLarkAppId).config.apiOnly === true; } catch { /* fail closed */ }
  if (!apiOnly || !cachedLarkAppId || !ds || ds.larkAppId !== cachedLarkAppId
    || ds.session.larkAppId !== cachedLarkAppId || !isHttpVirtualSession(ds.chatId)) {
    return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  }
  if (!triggerId || triggerId.length > 256 || url.searchParams.size !== 1) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_trigger_id' });
  }
  let observed = ds;
  if (!ds.latestAsyncTriggerId) {
    // Restored dormant workers can lack the in-memory latest pointer. Only a
    // strict, bot-owned durable latest receipt may replace that missing fact.
    const receipt = asyncTriggerStore.lookupStrict(params.sessionId);
    if (receipt?.ownerLarkAppId !== cachedLarkAppId || receipt.triggerId !== triggerId) {
      const none: NativeGatewayReminderStateResponse = { ok: true, reminder: null };
      return jsonRes(res, 200, none);
    }
    observed = { ...ds, latestAsyncTriggerId: receipt.triggerId };
  }
  const body: NativeGatewayReminderStateResponse = {
    ok: true,
    reminder: projectCoreOnlyReminderState(observed, triggerId) ?? null,
  };
  return jsonRes(res, 200, body);
});

/**
 * After a native gateway core took a new core profile: close the sessions frozen
 * on a CLI the bot no longer runs, with the sweep a Feishu bot's Agent save runs
 * (POST /api/bots/:larkAppId/cli). Sessions it skips (protected ownership, a
 * routing transfer) or fails to close stay as they are; only the counts are
 * logged, the per-session refusal or residual is logged by the sweep itself.
 */
async function closeSessionsOfReplacedAgent(larkAppId: string): Promise<void> {
  const swept = await closeCliMismatchedSessionsForBot(larkAppId);
  logger.info(
    `[native-gateway] core profile replaced; new sessions use the new settings; `
    + `sessions on a previous agent: closed=${swept.closed} residual=${swept.residual} failed=${swept.failed}`,
  );
}

/**
 * The gateway's configuration changed: the core settings new sessions use
 * (core/native-gateway-core-profile.ts). Exists only in a native gateway core;
 * there the server-wide gate admits it with the gateway's own credential alone
 * (NATIVE_GATEWAY_EXCLUSIVE_ROUTE_PATTERNS).
 *
 * Like a Feishu bot's Agent save, the profile is replaced and the sessions of a
 * replaced CLI are closed inside one exclusive bot turn mutation, and the answer
 * follows both: no turn is admitted in between, and a turn the gateway sends
 * after this answer never reaches a session of the previous CLI.
 */
ipcRoute('POST', NATIVE_GATEWAY_ROUTE_PATTERNS.coreProfile, async (req, res) => {
  if (!isNativeGatewayCoreProcess() || !cachedLarkAppId) return jsonRes(res, 404, { ok: false, error: 'not_found' });
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBodyOrBadJson(req, res, 1024 * 1024);
  if (body === BAD_JSON) return;
  const larkAppId = cachedLarkAppId;
  return withBotTurnMutation(larkAppId, async () => {
    const result = applyNativeGatewayCoreProfile(larkAppId, body);
    if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.error });
    if (result.changed) await closeSessionsOfReplacedAgent(larkAppId);
    const response: NativeGatewayCoreProfileResponse = { ok: true, changed: result.changed };
    return jsonRes(res, 200, response);
  });
});

/**
 * core-only 会话宿主事实：供嵌入方读取会话、CLI、后端、worker 与 native session 状态。
 *
 * 路由只在 startIpcServer({ coreOnlyPublicRoutes:true }) 时免 HMAC（持有网关凭据的原生网关
 * core 除外）；普通 fleet 仍需可信 host 鉴权。即使在 core-only 下也只允许本 daemon 的
 * apiOnly HTTP virtual session，且永不返回 tmux socket、worker token、PID、环境变量或任意终端写 capability。
 */
ipcRoute('GET', '/api/sessions/:sessionId/host-facts', (_req, res, params) => {
  const ds = findActiveBySessionId(params.sessionId);
  const session = ds?.session ?? sessionStore.getOwnedSession(params.sessionId);
  if (!session) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  if (!cachedLarkAppId || session.larkAppId !== cachedLarkAppId) {
    return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  }
  let apiOnly = false;
  try { apiOnly = getBot(cachedLarkAppId).config.apiOnly === true; } catch { /* fail closed below */ }
  if (!apiOnly || !isHttpVirtualSession(session.chatId)) {
    return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  }

  const backend = ds?.initConfig?.backendType ?? session.backendType ?? null;
  let backingProbe: import('../adapters/backend/types.js').SessionProbe | null = null;
  if (ds) {
    try {
      const target = persistentBackendTargetForSession(ds);
      if (target) backingProbe = probePersistentBackendTarget(target);
    } catch {
      backingProbe = 'unknown';
    }
  }
  const workerPresent = !!ds?.worker && !ds.worker.killed && ds.worker.exitCode === null;
  const facts = projectCoreOnlyHostFacts({
    sessionId: session.sessionId,
    sessionStatus: session.status,
    cli: ds?.initConfig?.cliId ?? session.cliLaunchSnapshot?.cliId ?? session.cliId ?? null,
    backend,
    nativeSessionId: session.cliSessionId ?? null,
    activeTurnId: ds?.activeInteractiveTurn?.turnId ?? null,
    workerPresent,
    workerReady: workerPresent && ds?.workerReady === true,
    workerGeneration: ds?.workerGeneration ?? session.workerGeneration ?? null,
    backingProbe,
  });
  return jsonRes(res, 200, { ok: true, facts });
});

ipcRoute('POST', '/api/sessions/:sessionId/trigger-result/supersede', async (req, res, params) => {
  const session = findOwnedSessionRecord(params.sessionId);
  if (!session || !cachedLarkAppId || session.larkAppId !== cachedLarkAppId) {
    return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  }
  let body: Record<string, unknown>;
  try { body = await readJsonBody<Record<string, unknown>>(req, 4_096); }
  catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  const predecessorTriggerId = typeof body.predecessorTriggerId === 'string' ? body.predecessorTriggerId.trim() : '';
  const successorTriggerId = typeof body.successorTriggerId === 'string' ? body.successorTriggerId.trim() : '';
  if (!predecessorTriggerId || !successorTriggerId || predecessorTriggerId === successorTriggerId) {
    return jsonRes(res, 400, { ok: false, error: 'distinct_trigger_ids_required' });
  }
  try {
    const outcome = asyncTriggerStore.supersedePendingTriggerByCompletedSuccessorStrict(
      params.sessionId,
      predecessorTriggerId,
      successorTriggerId,
      Date.now(),
      cachedLarkAppId,
    );
    if (outcome === 'superseded' || outcome === 'already_superseded') {
      const results = findActiveBySessionId(params.sessionId)?.asyncTriggerResults;
      if (results?.get(predecessorTriggerId)?.status === 'pending') results.delete(predecessorTriggerId);
      return jsonRes(res, 200, {
        ok: true,
        state: 'superseded',
        alreadyTerminal: outcome === 'already_superseded',
        predecessorTriggerId,
        successorTriggerId,
      });
    }
    return jsonRes(res, 409, { ok: false, error: outcome, predecessorTriggerId, successorTriggerId });
  } catch (error) {
    logger.warn(`[async-trigger] exact supersession failed session=${params.sessionId.slice(0, 8)}: ${error}`);
    return jsonRes(res, 409, { ok: false, error: 'trigger_supersession_rejected' });
  }
});

// 会话 insight：只读解析本会话的 transcript，产出动作 span / 失败聚合 / 规则建议
// （SafeInsightReport）。底层 services/insight 已做 fail-closed 脱敏投影——raw 命令
// 与输出永不进结构。detail=summary 只返聚合+建议（/insight 卡片、抽屉概览用）；
// detail=spans 才带脱敏 span（详情 tab 用）。owner-only 由 dashboard 外层 authed-only
// 路由 + /insight 命令层把关，IPC 自身 loopback-trusted。
ipcRoute('GET', '/api/sessions/:sessionId/turns', (req, res, params) => {
  const session = findSessionRecord(params.sessionId);
  if (!session) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const page = parseSessionTurnsPage(new URL(req.url ?? '/', 'http://localhost').searchParams);
  if (!page) return jsonRes(res, 400, { ok: false, error: 'invalid_turns_cursor_or_limit' });
  res.setHeader('cache-control', 'no-store');
  return jsonRes(res, 200, session.status === 'closed'
    ? readSessionTurns(config.session.dataDir, params.sessionId, page.since, 0)
    : readSessionTurns(config.session.dataDir, params.sessionId, page.since, page.limit));
});

ipcRoute('GET', '/api/sessions/:sessionId/insight', (req, res, params) => {
  const session = findSessionRecord(params.sessionId);
  if (!session) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.searchParams.get('detail') === 'conversation') {
    const offset = parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
    const limit = parseInt(url.searchParams.get('limit') ?? '50', 10) || 50;
    const role = url.searchParams.get('role') as InsightConversationRole | null;
    const severity = url.searchParams.get('severity') as InsightSeverity | null;
    const tag = url.searchParams.get('tag') as SafeSpanTag | null;
    const turnIndexes = url.searchParams.getAll('turnIndexes')
      .flatMap(v => v.split(','))
      .map(v => parseInt(v, 10))
      .filter(Number.isFinite);
    const conversation = buildSafeInsightConversation({
      cliId: session.cliId ?? 'unknown',
      sessionId: session.sessionId,
      cliSessionId: session.cliSessionId,
      cwd: session.workingDir,
      larkAppId: session.larkAppId,
    }, {
      offset,
      limit,
      q: url.searchParams.get('q') ?? undefined,
      role: role && ['user', 'a2a_agent', 'system', 'agent'].includes(role) ? role : undefined,
      severity: severity && ['bad', 'warn', 'info'].includes(severity) ? severity : undefined,
      tag: tag && ['failure', 'slow', 'retry', 'read_write_imbalance', 'diagnostic', 'normal'].includes(tag) ? tag : undefined,
      turnIndexes: turnIndexes.length ? turnIndexes : undefined,
    });
    return jsonRes(res, 200, { ok: true, conversation });
  }
  const detail: InsightDetail = url.searchParams.get('detail') === 'spans' ? 'spans' : 'summary';
  try {
    const report = buildSafeInsightReport({
      cliId: session.cliId ?? 'unknown',
      sessionId: session.sessionId,
      cliSessionId: session.cliSessionId,
      cwd: session.workingDir,
      larkAppId: session.larkAppId,
    }, { detail });
    jsonRes(res, 200, { ok: true, report });
  } catch (err: any) {
    jsonRes(res, 500, { ok: false, error: ipcErrorText(err) });
  }
});

ipcRoute('GET', '/api/sessions/:sessionId/insight/turn/:turnIndex', (req, res, params) => {
  const session = findSessionRecord(params.sessionId);
  if (!session) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const url = new URL(req.url ?? '/', 'http://localhost');
  const offset = parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
  const limit = parseInt(url.searchParams.get('limit') ?? '4000', 10) || 4000;
  try {
    const turn = buildSafeInsightTurnDetail({
      cliId: session.cliId ?? 'unknown',
      sessionId: session.sessionId,
      cliSessionId: session.cliSessionId,
      cwd: session.workingDir,
      larkAppId: session.larkAppId,
    }, parseInt(params.turnIndex, 10) || 0, { offset, limit });
    jsonRes(res, 200, { ok: true, turn });
  } catch (err: any) {
    jsonRes(res, 500, { ok: false, error: ipcErrorText(err) });
  }
});

// 跨会话 insight 总览：仍然只读、按需、owner-only（外层 dashboard route
// 不在 public-read 白名单）。只聚合本 daemon registry 里的 botmux 会话；
// 不扫整机 transcript，不返回 raw span/input/output。
ipcRoute('GET', '/api/insights/summary', async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '200', 10) || 200, 1), 500);
  const rows = composeDashboardSessionRows(bulkDashboardRowOptions);
  const overview = await buildSafeInsightOverview(rows.map(row => {
    const session = findSessionRecord(row.sessionId);
    return {
      cliId: row.cliId,
      sessionId: row.sessionId,
      cliSessionId: session?.cliSessionId,
      cwd: row.workingDir,
      workingDir: row.workingDir,
      title: row.title,
      botName: row.botName,
      larkAppId: row.larkAppId,
      status: row.status,
      lastMessageAt: row.lastMessageAt,
    };
  }), { limit });
  jsonRes(res, 200, { ok: true, overview });
});

// 部署 owner 的资料（名字 + 头像）——dashboard 左上角和历史弹窗展示「我」。
// owner 身份来自 deployment identity（ownerUnionId），头像经 contact API 查询
// （带缓存）；未绑定 owner 或查不到时回退名字/null。
ipcRoute('GET', '/api/owner-profile', requireBoundBot(async (_req, res) => {
  const me = getDeploymentIdentity(config.session.dataDir);
  if (!me.ownerUnionId) return jsonRes(res, 200, { ok: false, error: 'owner_unbound', name: me.ownerName ?? null });
  const p = await getUserProfile(cachedLarkAppId, me.ownerUnionId, 'union_id');
  jsonRes(res, 200, { ok: true, name: p?.name ?? me.ownerName ?? null, avatarUrl: p?.avatarUrl ?? null });
}, NOT_BOUND_BODY.okFalse));

// Dashboard-authenticated connector event, not a user-message or model-output hook.
ipcRoute('POST', '/api/sessions/:sessionId/live-stage', async (req, res, params) => {
  let event;
  try { event = parseHandoffCardEvent(await readJsonBody(req)); }
  catch { return jsonRes(res, 400, { ok: false, error: 'bad_live_stage' }); }
  const active = findActiveBySessionId(params.sessionId);
  if (!active) return jsonRes(res, 409, { ok: false, error: 'session_not_active' });
  if (sessionTransportDisabled(active) || active.scope !== 'chat' || active.chatType !== 'group') {
    return jsonRes(res, 409, { ok: false, error: 'live_stage_unavailable' });
  }
  try {
    await updateHandoffLiveCard(active, event);
    return jsonRes(res, 200, { ok: true });
  } catch (error) {
    return jsonRes(res, 409, { ok: false, error: error instanceof Error ? error.message : 'live_stage_failed' });
  }
});

// 会话重命名：dashboard 看板卡片就地编辑 Botmux 的 canonical title；运行中的
// Codex/Claude Code 再收到一条 best-effort 原生 /rename，同步其 resume picker。
// 飞书话题标题不受影响。全视图（看板/状态板/表格/抽屉）读同一字段。
ipcRoute('POST', '/api/sessions/:sessionId/rename', async (req, res, params) => {
  const body = await readJsonBodyOrBadJson<{ title?: unknown; source?: unknown } & Record<string, unknown>>(req, res);
  if (body === BAD_JSON) return;
  const active = findActiveBySessionId(params.sessionId);
  const auth = sessionCliIpcAuth(req, active, params.sessionId, body);
  if (!auth.ok) return jsonRes(res, 403, { ok: false, error: auth.error });
  const title = normalizeSessionTitle(body.title);
  if (!title) return jsonRes(res, 400, { ok: false, error: 'bad_title' });
  const session = active?.session ?? sessionStore.getOwnedSession(params.sessionId);
  if (!session) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const source = normalizeSessionTitleSource(body.source, 'dashboard');
  const updated = updateSessionTitle(session, title, source);
  if (!updated.ok) return jsonRes(res, 400, { ok: false, error: updated.error });
  if (active) scheduleStreamingCardTitlePatch(active);
  const localSourceMetadata = isCoreOnlyProcess() && typeof req.headers[EXPECTED_CORE_BOOT_HEADER] === 'string';
  const agentSync = active && !localSourceMetadata
    ? requestAgentSessionRename(active, updated.title)
    : { status: 'not_running' as const };
  jsonRes(res, 200, {
    ok: true,
    title: updated.title,
    titleUpdatedAt: updated.updatedAt,
    titleSource: updated.source,
    agentSync: agentSync.status,
  });
});

// 会话锁定：保护被锁定会话不被 dashboard「清理空闲」批量关闭。锁定是会话元数据，
// 不影响用户显式点击关闭/批量关闭，避免把会话变成不可管理状态。
ipcRoute('POST', '/api/sessions/:sessionId/lock', async (req, res, params) => {
  const body = await readJsonBodyOrBadJson<{ locked?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (typeof body.locked !== 'boolean') return jsonRes(res, 400, { ok: false, error: 'bad_locked' });
  const session = findOwnedSessionRecord(params.sessionId);
  if (!session) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  if (body.locked) session.locked = true;
  else delete session.locked;
  sessionStore.updateSession(session);
  const locked = !!session.locked;
  dashboardEventBus.publish({
    type: 'session.update',
    body: { sessionId: params.sessionId, patch: { locked } },
  });
  jsonRes(res, 200, { ok: true, locked });
});

/**
 * Mint the WRITABLE web-terminal link for a live session — the dashboard
 * counterpart to the Lark card's "🔑 获取操作链接" button. Returns the URL with
 * the worker's write `?token=` appended, built daemon-side via buildTerminalUrl
 * so it picks up this process's live terminal-proxy state (the dashboard
 * aggregator can't see it). The token is returned ONLY here, on demand —
 * deliberately never embedded in /api/sessions rows or the SSE stream.
 *
 * Two gates protect it: at the dashboard's HTTP boundary this path is absent
 * from the public allow-list, so an anonymous browser 401s; and here on the
 * daemon IPC, ipcHmacAuthorized requires a loopback-HMAC signed with
 * .dashboard-secret, so a local process that merely knows the ipcPort still
 * can't pull a write token.
 */
ipcRoute('GET', '/api/sessions/:sessionId/write-link', (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (!sessionSupportsWebTerminal(ds)) {
    return jsonRes(res, 409, { ok: false, error: 'terminal_unsupported' });
  }
  // Riff backend: the sandbox URL is the writable link — no local worker needed.
  if (ds.riffAccessUrl) {
    jsonRes(res, 200, { ok: true, url: ds.riffAccessUrl });
    return;
  }
  const port = ds.workerPort ?? ds.session.webPort;
  if (!port || !ds.workerToken) return jsonRes(res, 409, { ok: false, error: 'terminal_unavailable' });
  jsonRes(res, 200, { ok: true, url: buildTerminalUrl(ds, { write: true }) });
});

/**
 * Read-only twin of write-link: the base capability URL the Feishu card's
 * 「打开 Web 终端」button also hands out (viewToken, never the write token).
 * The viewToken here is the worker's PER-BOOT token — it dies with the worker
 * generation and is deliberately not bound to any dashboard auth
 * session. The central dashboard therefore REPLACES it with a short-lived
 * signed read grant bound to the requesting identity before answering its own
 * /api/sessions/:id/view-link (P1-5); this loopback-HMAC route never reaches a
 * browser directly. That grant is also PINNED to the boot generation derived
 * from this very token, so the value must be present and current — a live port
 * left over from a previous boot (persisted `session.webPort` outliving the
 * worker) is not enough. Same guard shape as write-link.
 *
 * Knowing any view capability never grants terminal input, so the link stays
 * read-only by construction rather than by UI convention.
 */
ipcRoute('GET', '/api/sessions/:sessionId/view-link', (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (terminalSessionSuspended(ds)) return jsonRes(res, 503, { ok: false, error: 'terminal_suspended' });
  const port = ds.workerPort ?? ds.session.webPort;
  if (!port || !ds.workerViewToken) return jsonRes(res, 409, { ok: false, error: 'terminal_unavailable' });
  jsonRes(res, 200, { ok: true, url: buildTerminalUrl(ds, { viewScope: 'worker' }) });
});

/**
 * Dashboard「复现命令」：返回该 active session 本次冷启的**近似**可复现 CLI 调用
 * （bin + argv + cwd + 权威注入 env），供用户粘到调试终端改参数复现。命令原样保留
 * （含 write token / --append-system-prompt / 凭证 env），与 write-link 同一把
 * loopback-HMAC 锁：匿名浏览器在 dashboard HTTP 边界就 401（该路径不在 allow-list），
 * 本机知道 ipcPort 的进程也过不了 ipcHmacAuthorized。仅持管理 cookie 的写权限视图能取。
 *
 * 只读 active session 的**内存**字段（DaemonSession.spawnCommand）：命令含凭证，
 * 绝不落盘，也绝不从 closed/持久化 session 取（那既无值也避免误暴露）。daemon 重启后
 * 到 worker 再次 ready 之前返回 unavailable——可接受。warm reattach 不重算命令，此时
 * 亦为空。riff 后端无本地 bin/args，worker 侧不产出命令，这里同样 unavailable。
 */
ipcRoute('GET', '/api/sessions/:sessionId/spawn-command', (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  const cmd = ds.spawnCommand;
  if (!cmd) return jsonRes(res, 404, { ok: false, error: 'spawn_command_unavailable' });
  jsonRes(res, 200, { ok: true, command: cmd });
});

/**
 * Deliver the writable-terminal card privately to the bot's owner(s) — the
 * `botmux term-link <id>` CLI command's backend. Unlike the GET route above
 * (which returns the URL to its single authenticated caller), this POSTs the
 * card into the owners' private Lark channels (ephemeral → DM fallback) and
 * returns ONLY delivery counts: the write token never crosses back to the CLI /
 * stdout. Same loopback-HMAC gate as write-link — it still hands out a control
 * credential, just into Lark rather than into the HTTP response.
 */
ipcRoute('POST', '/api/sessions/:sessionId/write-link-card', async (req, res, params) => {
  if (!ipcHmacAuthorized(req)) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  const ds = findActiveBySessionId(params.sessionId);
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'session_not_active' });
  if (sessionTransportDisabled(ds)) return jsonRes(res, 200, { ok: false, error: 'no_feishu_transport' });
  const r = await deliverWriteLinkCardToOwners(ds);
  const status = r.ok ? 200
    : r.error === 'terminal_unavailable' || r.error === 'terminal_unsupported' ? 409
    : r.error === 'no_owner' ? 422
    : 502;
  jsonRes(res, status, r);
});

/**
 * Reactivate a closed session — counterpart to `/close`. Used by both the
 * "▶️ 恢复会话" card button (via card-handler) and the `botmux resume <id>`
 * CLI command (via this HTTP route). The CLI route also drops a notice into
 * the original Lark thread so users see why the session is alive again.
 */
ipcRoute('POST', '/api/sessions/:sessionId/resume', async (req, res, params) => {
  const parsedBody = await readJsonBody<unknown>(req, 4_096).catch(() => ({}));
  // JSON accepts null, arrays, and scalars. Treat all non-record input as an
  // empty option bag before resuming, so a malformed optional body can never
  // turn a successful state transition into a 500 below.
  const body: { reconcileStreamingCard?: unknown } = parsedBody !== null
    && typeof parsedBody === 'object'
    && !Array.isArray(parsedBody)
    ? parsedBody as { reconcileStreamingCard?: unknown }
    : {};
  const sessionId = params.sessionId;
  const sourceSession = findSessionRecord(sessionId);
  if (!sourceSession) return jsonRes(res, 404, { ok: false, error: 'not_found' });
  // Legacy persisted sessions may carry an empty larkAppId and are hydrated
  // with this daemon's identity by resumeSession. Use the same fallback for
  // admission instead of rejecting an otherwise valid recovery record.
  const larkAppId = sourceSession.larkAppId || cachedLarkAppId || '__legacy_unbound__';
  return withBotTurnAdmission(larkAppId, async () => {
  const reg = getActiveSessionsRegistry();
  if (!reg) return jsonRes(res, 503, { ok: false, error: 'registry_unavailable' });
  const result = await resumeSession(sessionId, reg);
  if (!result.ok) {
    const status = result.error === 'not_found' ? 404 : 409;
    return jsonRes(res, status, { ok: false, error: result.error, activeSessionId: result.activeSessionId });
  }

  const ds = result.ds;
  // `?wake=1` is an opt-in operational hook (no UI/CLI caller wires it today —
  // it's meant for direct `curl` recovery): instead of the default lazy
  // cold-resume on the next inbound message, fork the worker immediately so the
  // session is usable right away. Off by default keeps every existing caller's
  // behaviour unchanged.
  const wake = new URL(req.url ?? '/', 'http://localhost').searchParams.get('wake') === '1';
  // Tell the dashboard the row flipped back to active (mirror of session.update
  // emitted by closeSession). Use `null` for closedAt — `undefined` would be
  // dropped by JSON.stringify on the SSE wire and the aggregator's spread
  // (`{...cur, ...patch}`) would leave the stale closedAt in place.
  dashboardEventBus.publish({
    type: 'session.update',
    body: {
      sessionId,
      patch: {
        status: 'active',
        closedAt: null,
        restoreFailed: null,
        queuedActivationPending: null,
        queuedActivationTailCount: null,
      },
    },
  });

  // Notify the original chat so humans see why the session is alive again.
  // Routing follows session.scope — thread-scope replies into the thread root
  // (reply_in_thread=true), chat-scope posts a plain message to the chat (any
  // reply_in_thread call would silently get rejected or land on a stale root).
  const cliId = ds.session.cliId;
  const botCfg = ds.larkAppId ? getBot(ds.larkAppId).config : undefined;
  const cliName = sessionConfiguredRuntimeDisplayName(ds.session, botCfg?.cliRuntime)
    ?? getCliDisplayName(cliId ?? botCfg?.cliId ?? 'claude-code');
  const loc = localeForBot(ds.larkAppId);
  // Plain text — the Lark client does the {"text": …} wrapping for 'text'.
  // Mirror the card-button / /resume receipt wording: when the adapter can only
  // resume a precise cliSessionId and none was persisted, the next spawn is a
  // fresh CLI, so say so instead of claiming the old history is back.
  const notice = resumeSuccessMessage(
    result, cliName, loc, dshRuntimeForSession(ds), resumeProbeEnvForSession(ds, botCfg), getSessionWorkingDir(ds),
    botCfg?.suppressResumeSuccessNotice,
  );
  const postResumeNotice = async (): Promise<void> => {
    if (!notice || !ds.larkAppId) return;
    if (!sessionTransportDisabled(ds)) {
      if (ds.scope === 'chat' && ds.chatId) {
        await getChatMode(ds.larkAppId, ds.chatId, { forceRefresh: true })
          .then((mode) => mode === 'topic' && ds.session.rootMessageId
            ? replyMessage(ds.larkAppId, ds.session.rootMessageId, notice, 'text', true)
            : sendMessage(ds.larkAppId, ds.chatId, notice, 'text'))
          .catch(err => logger.debug(`[resume] failed to post chat-scope resume notice: ${err}`));
      } else if (ds.session.rootMessageId) {
        await replyMessage(ds.larkAppId, ds.session.rootMessageId, notice, 'text', true)
          .catch(err => logger.debug(`[resume] failed to post thread-scope resume notice: ${err}`));
      }
    }
  };

  // `/sessions` resumes from a card outside the original topic, so there is no
  // clicked in-topic card callback to replace the stale "session closed" card.
  // Opt in explicitly from that caller: publish the fresh waiting card first,
  // then withdraw its predecessor. Keep CLI/dashboard resume behavior stable.
  const staleCardId = ds.streamCardId;
  const shouldReconcileStreamingCard = body.reconcileStreamingCard === true
    && ds.scope === 'thread'
    && !!ds.session.rootMessageId
    && !!staleCardId
    && staleCardId !== CARD_POSTING_SENTINEL
    && botCfg?.privateCard !== true;
  if (shouldReconcileStreamingCard) {
    const rootMessageId = ds.session.rootMessageId!;
    void reconcileResumedStreamingCard(
      ds,
      staleCardId,
      (cardJson, uuid) => replyMessage(ds.larkAppId, rootMessageId, cardJson, 'interactive', true, uuid),
    ).then(async (result) => {
      if (result.status === 'committed') await postResumeNotice();
    }).catch(async (err) => {
      logger.warn(`[resume] failed to reconcile original streaming card: ${ipcErrorText(err)}`);
      await postResumeNotice();
    });
  } else {
    void postResumeNotice();
  }

  // Report the EFFECTIVE action, not the raw request flag. Remote Runner resume
  // materializes its provider immediately inside resumeSession, so an optional
  // wake request only applies when that path did not already create a worker.
  const woke = wake && (!ds.worker || ds.worker.killed);
  if (woke) {
    forkWorker(ds, '', true);
  }

  jsonRes(res, 200, {
    ok: true,
    sessionId,
    resumeMessage: notice,
    recoveryPending: result.recoveryPending === true,
    wake: woke,
    title: ds.session.title,
    chatId: ds.chatId,
    rootMessageId: ds.session.rootMessageId,
    workingDir: ds.session.workingDir,
    cliId,
  });
  });
});

/**
 * Cross-daemon session transfer endpoint.
 *
 * Called by a *leader* daemon during `/relay --create` to instruct *peer*
 * daemons to migrate their own session (located by `sourceAnchor`) into a
 * newly-created chat. The peer daemon authenticates the request and runs its
 * own `transferSession()` internally — the leader never touches another
 * daemon's process / tmux / jsonl directly.
 *
 * Security:
 *   - Only accepts requests from 127.0.0.1 (no remote daemon coordination).
 *   - `requesterLarkAppId` must be a known bot in this machine's bots
 *     registry. The threat model assumes a malicious bot daemon process is
 *     already root-equivalent on the box; this check just prevents random
 *     other 127.0.0.1 processes from forging migrations.
 *   - `sourceAnchor` must match a session currently owned by *this* daemon
 *     (peer can only move its own sessions — never anybody else's).
 *   - Owner-only: only the original session owner may relocate the session.
 *
 * The leader passes `targetRootMessageId` — typically the leader's M1
 * notification message — so the peer's session lands anchored on a real
 * message in the new chat. Since the new chat is always chat-scope, the
 * rootMessageId is only used for audit / display, not routing.
 */
ipcRoute('POST', '/api/sessions/migrate-to-chat', async (req, res) => {
  const remote = req.socket.remoteAddress;
  // node may report '127.0.0.1' or '::ffff:127.0.0.1' (IPv4 mapped) or '::1'.
  // 复用 loopback-peers：定制内核把 loopback peer 上报成 LAN IP 时，
  // BOTMUX_LOOPBACK_PEERS 放行的地址同样适用于此跨 daemon 迁移端点。
  const localish = remote ? isLoopbackPeer(remote) : false;
  if (!localish) return jsonRes(res, 403, { ok: false, error: 'not_local' });

  let body: {
    sourceAnchor?: string;
    targetChatId?: string;
    targetRootMessageId?: string;
    requesterLarkAppId?: string;
    requestingUserOpenId?: string;
    requestingUserUnionId?: string;
  };
  try {
    body = await readJsonBody(req);
  } catch {
    return jsonRes(res, 400, { ok: false, error: 'invalid_json' });
  }
  const { sourceAnchor, targetChatId, targetRootMessageId, requesterLarkAppId, requestingUserOpenId, requestingUserUnionId } = body;
  if (!sourceAnchor || !targetChatId || !targetRootMessageId || !requesterLarkAppId || !requestingUserOpenId) {
    return jsonRes(res, 400, { ok: false, error: 'missing_field' });
  }

  // Requester must be a live botmux daemon — not a random localhost process
  // pretending to be one. We check the cross-process daemon registry
  // (~/.botmux/data/dashboard-daemons/<larkAppId>.json + heartbeat) rather
  // than this process's local bot list: in production each bot has its own
  // daemon process, and a per-process `getAllBots()` only sees its OWN bot
  // (botmux is one-daemon-per-bot at boot, daemon.ts:2367). Using the
  // registry lets the peer recognise the leader bot.
  const requesterKnown = listOnlineDaemons().some(d => d.larkAppId === requesterLarkAppId);
  if (!requesterKnown) return jsonRes(res, 403, { ok: false, error: 'unknown_requester' });

  // Locate this daemon's own session at the given source anchor. We match
  // by anchor (rootMessageId for thread-scope, chatId for chat-scope) AND
  // larkAppId — multi-bot threads share a rootMessageId but each bot's
  // session is uniquely keyed by (anchor, larkAppId).
  const reg = getActiveSessionsRegistry();
  if (!reg) return jsonRes(res, 503, { ok: false, error: 'registry_unavailable' });

  let ds: ReturnType<typeof findActiveBySessionId> = undefined;
  for (const candidate of reg.values()) {
    const candAnchor = sessionAnchorId(candidate);
    if (candAnchor === sourceAnchor && candidate.larkAppId === cachedLarkAppId) {
      ds = candidate;
      break;
    }
  }
  if (!ds) return jsonRes(res, 404, { ok: false, error: 'no_session_at_anchor' });

  // Owner-only: the user who triggered /relay --create must own this peer's
  // session too. If a peer's session is owned by someone else, we refuse —
  // the leader summarises this as "skipped: not your session" rather than
  // forcing a transfer of someone else's work.
  //
  // Cross-app identity: Lark `open_id` is app-scoped — the same user has a
  // different open_id in each bot's namespace, so leader's senderOpenId
  // and peer's stored ownerOpenId cannot be compared directly. Prefer
  // `union_id` (stable across apps within a tenant) when both sides have
  // it. Sessions persisted before ownerUnionId existed fall through to a
  // lazy backfill: resolve peer's stored open_id → union_id via Lark API
  // (using PEER's bot client, so the open_id is in the right namespace),
  // persist for next time, and compare.
  if (ds.session.ownerOpenId) {
    let peerOwnerUnionId = ds.session.ownerUnionId;
    if (!peerOwnerUnionId && requestingUserUnionId) {
      // Backfill: legacy session, look up the union_id via Lark API once
      // and persist it so subsequent comparisons (and any other code path
      // that grows to read it) are fast.
      const looked = await resolveUnionIdFromOpenId(ds.larkAppId, ds.session.ownerOpenId);
      if (looked) {
        peerOwnerUnionId = looked;
        ds.session.ownerUnionId = looked;
        sessionStore.updateSession(ds.session);
      }
    }
    const ownerMatch = (peerOwnerUnionId && requestingUserUnionId)
      ? peerOwnerUnionId === requestingUserUnionId
      // Same-bot fallback (no union_id on either side): open_id namespaces
      // match, so direct compare works.
      : ds.session.ownerOpenId === requestingUserOpenId;
    if (!ownerMatch) {
      return jsonRes(res, 403, { ok: false, error: 'not_session_owner' });
    }
  }

  // Target chat was built by the leader's /relay --create — by
  // construction a regular group, chat-scope (M1 is the audit anchor).
  const result = await transferSession(ds.session.sessionId, targetChatId, targetRootMessageId, 'group', 'chat');
  if (!result.ok) {
    return jsonRes(res, 500, { ok: false, error: result.error });
  }
  jsonRes(res, 200, { ok: true, sessionId: ds.session.sessionId });
});

ipcRoute('POST', '/api/sessions/:sessionId/locate', async (req, res, params) => {
  const sid = params.sessionId;
  let body: unknown;
  try {
    body = await readJsonBody(req, 8 * 1024);
  } catch (err) {
    return jsonRes(res, err instanceof JsonBodyTooLargeError ? 413 : 400, {
      ok: false,
      error: err instanceof JsonBodyTooLargeError ? 'body_too_large' : 'invalid_json',
    });
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonRes(res, 400, { ok: false, error: 'body_must_be_object' });
  }
  const expected = body as SessionLocateExpectedScope;
  const acq = locateLimiter.tryAcquire(sid);
  if (!acq.ok) {
    res.writeHead(429, {
      'content-type': 'application/json',
      'retry-after': String(Math.ceil(acq.retryAfterMs / 1000)),
    });
    res.end(JSON.stringify({ ok: false, error: 'rate_limited', retryAfterMs: acq.retryAfterMs }));
    return;
  }
  // Resolve owning session (active first, then closed-store fallback). The
  // locate marker is a bare @-mention of the session's owner — no other text,
  // no AppLink redirect on the frontend. The notification on the user's
  // device is enough to navigate them back to the topic.
  const ds = findActiveBySessionId(sid);
  const closed = ds ? null : sessionStore.getSession(sid);
  const ctx = ds
    ? {
        larkAppId: ds.larkAppId,
        chatId: ds.chatId,
        scope: ds.session.scope,
        status: ds.session.status,
        rootMessageId: ds.session.rootMessageId,
        ownerOpenId: ds.session.ownerOpenId,
      }
    : closed
      ? {
          larkAppId: closed.larkAppId ?? '',
          chatId: closed.chatId,
          scope: closed.scope,
          status: closed.status,
          rootMessageId: closed.rootMessageId,
          ownerOpenId: closed.ownerOpenId,
        }
      : null;
  if (!ctx || !ctx.larkAppId) {
    return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  }
  // Optional compare-before-locate guard used by the public `/sessions` card.
  // Existing dashboard callers send `{}` and keep their historical behavior.
  // When present, every field is checked against the daemon's latest row so a
  // transfer/close racing the card handler's fresh GET fails closed here.
  if (!matchesExpectedSessionLocateScope(ctx, expected)) {
    return jsonRes(res, 409, { ok: false, error: 'session_scope_changed' });
  }
  if (!ctx.ownerOpenId) {
    return jsonRes(res, 422, { ok: false, error: 'no_owner' });
  }
  // No-transport session (apiOnly bot or HTTP virtual chat) has no Feishu thread
  // to @-locate the owner in — the replyMessage below would dial Feishu.
  if (sessionTransportDisabled({ chatId: ds?.chatId ?? closed?.chatId, larkAppId: ctx.larkAppId })) {
    return jsonRes(res, 200, { ok: false, error: 'no_feishu_transport' });
  }
  try {
    const messageId = await sendSessionOwnerThreadNotification({
      larkAppId: ctx.larkAppId,
      rootMessageId: ctx.rootMessageId,
      ownerOpenId: ctx.ownerOpenId,
    });
    jsonRes(res, 200, { ok: true, messageId });
  } catch (err) {
    jsonRes(res, 502, { ok: false, error: ipcErrorText(err) });
  }
});

// ─── Schedules ─────────────────────────────────────────────────────────────

type SchedulePreconditionWriteParseResult =
  | {
      ok: true;
      supplied: boolean;
      create?: SchedulePreconditionDefinition;
      update?: SchedulePreconditionMutation;
    }
  | { ok: false; field: 'preconditionEnabled' | 'preconditionScript' | 'preconditionFilePath' };

/** Parse the authenticated schedule precondition write DTO. Source values go
 * directly to protected storage; authenticated management reads receive a
 * validated flat projection from that sidecar rather than from the task row. */
function parseSchedulePreconditionWrite(
  body: Record<string, unknown>,
  operation: 'create' | 'update',
): SchedulePreconditionWriteParseResult {
  const enabledPresent = Object.hasOwn(body, 'preconditionEnabled');
  const scriptPresent = Object.hasOwn(body, 'preconditionScript');
  const filePresent = Object.hasOwn(body, 'preconditionFilePath');
  const supplied = enabledPresent || scriptPresent || filePresent;

  if (enabledPresent && typeof body.preconditionEnabled !== 'boolean') {
    return { ok: false, field: 'preconditionEnabled' };
  }
  if (scriptPresent && filePresent) {
    return { ok: false, field: 'preconditionFilePath' };
  }

  const enabled = enabledPresent ? body.preconditionEnabled as boolean : undefined;
  let source: SchedulePreconditionSource | undefined;
  if (scriptPresent) {
    if (body.preconditionScript === null) {
      if (operation === 'create' || enabledPresent) {
        return { ok: false, field: 'preconditionScript' };
      }
      return { ok: true, supplied, update: { action: 'clear' } };
    }
    try {
      source = validateSchedulePreconditionSource({
        kind: 'inline',
        script: body.preconditionScript,
      });
    } catch {
      return { ok: false, field: 'preconditionScript' };
    }
  } else if (filePresent) {
    try {
      source = validateSchedulePreconditionSource({
        kind: 'file',
        path: body.preconditionFilePath,
      });
      if (source.kind !== 'file') throw new TypeError('invalid_schedule_precondition_file_source');
      assertSchedulePreconditionFilePathTrusted(source.path);
    } catch {
      return { ok: false, field: 'preconditionFilePath' };
    }
  }

  if (source) {
    if (operation === 'create') {
      return {
        ok: true,
        supplied,
        create: { enabled: enabled ?? true, source },
      };
    }
    return {
      ok: true,
      supplied,
      update: enabled === undefined
        ? { action: 'replace', source }
        : { action: 'replace', source, enabled },
    };
  }

  if (enabled !== undefined) {
    if (operation === 'create') {
      // The create form defaults off. With no source, false is a no-op and
      // true is incomplete rather than a phantom configured condition.
      return enabled
        ? { ok: false, field: 'preconditionEnabled' }
        : { ok: true, supplied };
    }
    return {
      ok: true,
      supplied,
      update: { action: 'set-enabled', enabled },
    };
  }

  return { ok: true, supplied };
}

export interface ScheduleRow {
  id: string;
  calendar?: string;
  calendarDayType?: import('../services/work-calendar.js').CalendarDayType;
  lastCalendarCheck?: ScheduledTask['lastCalendarCheck'];
  nextEligibleRunAt?: string | null;
  calendarCheck?: ScheduledTask['lastCalendarCheck'];
  name: string;
  schedule: string;
  parsed: ParsedSchedule;
  prompt: string;
  workingDir: string;
  chatId: string;
  /** Effective target chats. Legacy single-chat tasks are projected as one item. */
  chatIds: string[];
  rootMessageId?: string;
  scope?: 'thread' | 'chat';
  executionPosition?: ScheduleExecutionPosition;
  topicTitle?: string;
  larkAppId?: string;
  botName?: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  lastStatus?: 'running' | 'ok' | 'error' | 'skipped' | 'deferred';
  lastError?: string;
  repeat?: { times: number | null; completed: number };
  /** until-done state, run ledger and owner notification settings. They feed
   *  the shared schedule support summary (schedule-followup) on the Dashboard
   *  and Lark cards; without them the wire row renders the wrong stop
   *  condition ("stops after one run") and never shows failure counts. The
   *  anonymous public board still strips `ownerOpenId` via
   *  redactSchedulesForPublic. */
  untilDone?: ScheduledTask['untilDone'];
  runStats?: ScheduledTask['runStats'];
  notify?: ScheduledTask['notify'];
  ownerOpenId?: ScheduledTask['ownerOpenId'];
  deliver?: 'origin' | 'local' | 'new-topic';
  silent?: boolean;
  followActive?: boolean;
  /** Per-task CLI model / effort; absent means "the bot's configuration". */
  model?: string;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  hasPrecondition: boolean;
  preconditionEnabled?: boolean;
  /** Authenticated management projection of the protected source. Internal
   * sidecar references and hashes are never exposed. */
  preconditionSource?: SchedulePreconditionSource['kind'];
  preconditionScript?: string;
  preconditionFilePath?: string;
  feishuChatLink: string;
}

type ScheduleChatTargetsParseResult =
  | { ok: true; chatId: string; chatIds: string[] }
  | { ok: false; field: 'chatId' | 'chatIds' };

/** Accept the legacy singular target and the Dashboard's multi-target array.
 * The array is authoritative when supplied; requiring an agreeing legacy field
 * avoids two different "primary" targets in one request. */
type ScheduleModelWriteResult =
  | { ok: true; model?: string | null; reasoningEffort?: ScheduleReasoningEffort | null }
  | { ok: false; field: string; error: string };

/**
 * Parse and validate a write to a task's per-task model / reasoning effort.
 *
 * Unlike fire time — which degrades a stale pairing to the bot's configuration
 * so a run is never skipped — a dashboard write is a human sitting in front of
 * the form, so an unusable pairing is rejected outright and they can fix it.
 * The gate mirrors the trigger API and schedule execution policy, independently
 * of bot-level effort controls. The effort must exist on the model the run uses.
 *
 * `''` / `null` clears the override (`update` only); absent leaves it alone.
 */
function parseScheduleModelWrite(
  body: Record<string, unknown>,
  larkAppId: string,
  mode: 'create' | 'update',
  current?: { model?: string; reasoningEffort?: ScheduleReasoningEffort },
): ScheduleModelWriteResult {
  const out: { model?: string | null; reasoningEffort?: ScheduleReasoningEffort | null } = {};
  if (body.model !== undefined) {
    if (body.model !== null && typeof body.model !== 'string') {
      return { ok: false, field: 'model', error: 'invalid_field' };
    }
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model && mode === 'create') {
      // A create with an empty model simply pins nothing.
    } else {
      out.model = model || null;
    }
  }
  if (body.reasoningEffort !== undefined) {
    if (body.reasoningEffort === null || body.reasoningEffort === '') {
      if (mode === 'update') out.reasoningEffort = null;
    } else if (!scheduleStore.isScheduleReasoningEffort(body.reasoningEffort)) {
      return { ok: false, field: 'reasoningEffort', error: 'invalid_field' };
    } else {
      out.reasoningEffort = body.reasoningEffort;
    }
  }
  if (out.model === undefined && out.reasoningEffort === undefined) return { ok: true };

  // Validate the SETTLED task, not just this request: an update supplying only
  // an effort must be checked against the model the task already pinned.
  const model = out.model === undefined ? current?.model : (out.model ?? undefined);
  const reasoningEffort = out.reasoningEffort === undefined
    ? current?.reasoningEffort
    : (out.reasoningEffort ?? undefined);
  if (!model && !reasoningEffort) return { ok: true, ...out };

  let botCfg: BotConfig | undefined;
  try { botCfg = getBot(larkAppId).config; } catch { botCfg = undefined; }
  if (!allowsTaskModelOverride(botCfg?.cliId)) {
    return {
      ok: false,
      field: 'model',
      error: `CLI ${botCfg?.cliId ?? '(unset)'} 不支持任务级模型/思考强度`,
    };
  }
  const effectiveModel = model ?? botCfg?.model;
  if (reasoningEffort
      && !cliModelSupportsReasoningEffort(botCfg?.cliId, effectiveModel, reasoningEffort)) {
    return {
      ok: false,
      field: 'reasoningEffort',
      error: `模型 ${effectiveModel || '（Agent 默认模型）'} 不支持思考强度 ${reasoningEffort}`,
    };
  }
  return { ok: true, ...out };
}

function parseScheduleChatTargets(
  body: Record<string, unknown>,
  required: boolean,
): ScheduleChatTargetsParseResult | undefined {
  const hasChatId = body.chatId !== undefined;
  const hasChatIds = body.chatIds !== undefined;
  if (!hasChatId && !hasChatIds) {
    return required ? { ok: false, field: 'chatId' } : undefined;
  }

  const legacyChatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
  if (hasChatId && !legacyChatId) return { ok: false, field: 'chatId' };

  const rawTargets = hasChatIds ? body.chatIds : [legacyChatId];
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return { ok: false, field: 'chatIds' };
  }
  const chatIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTargets) {
    if (typeof raw !== 'string' || !raw.trim()) return { ok: false, field: 'chatIds' };
    const chatId = raw.trim();
    if (seen.has(chatId)) continue;
    seen.add(chatId);
    chatIds.push(chatId);
  }
  if (chatIds.length === 0) return { ok: false, field: 'chatIds' };
  if (hasChatId && legacyChatId !== chatIds[0]) return { ok: false, field: 'chatId' };
  return { ok: true, chatId: chatIds[0], chatIds };
}

function schedulePreconditionProjection(
  task: ScheduledTask,
): Pick<
  ScheduleRow,
  | 'hasPrecondition'
  | 'preconditionEnabled'
  | 'preconditionSource'
  | 'preconditionScript'
  | 'preconditionFilePath'
> {
  const effectiveAppId = task.larkAppId ?? cachedLarkAppId;
  if (!effectiveAppId) {
    return task.preconditionRef === undefined
      ? { hasPrecondition: false }
      : { hasPrecondition: true, preconditionEnabled: true };
  }
  try {
    const resolved = resolveSchedulePrecondition(task, effectiveAppId);
    if (resolved.kind === 'none') return { hasPrecondition: false };
    return resolved.source.kind === 'inline'
      ? {
          hasPrecondition: true,
          preconditionEnabled: resolved.enabled,
          preconditionSource: 'inline',
          preconditionScript: resolved.source.script,
        }
      : {
          hasPrecondition: true,
          preconditionEnabled: resolved.enabled,
          preconditionSource: 'file',
          preconditionFilePath: resolved.source.path,
        };
  } catch {
    // A damaged/mismatched protected record blocks execution. Keep the list
    // usable without leaking storage details, and represent that state as an
    // active gate rather than incorrectly claiming no condition exists.
    logger.error(
      `[schedule-precondition] management projection unavailable for task ${task.id}; projecting fail-closed gate`,
    );
    return { hasPrecondition: true, preconditionEnabled: true };
  }
}

function composeScheduleRow(t: ScheduledTask): ScheduleRow {
  return {
    calendar: t.calendar,
    calendarDayType: t.calendar ? t.calendarDayType ?? 'workday' : undefined,
    lastCalendarCheck: t.lastCalendarCheck,
    ...previewTaskCalendar(t, t.larkAppId ?? cachedLarkAppId),
    id: t.id,
    name: t.name,
    schedule: t.schedule,
    parsed: t.parsed,
    prompt: t.prompt,
    workingDir: t.workingDir,
    chatId: t.chatId,
    chatIds: scheduleStore.effectiveScheduleChatIds(t),
    rootMessageId: t.rootMessageId,
    scope: t.scope,
    executionPosition: scheduler.resolveTaskExecutionPosition(t),
    topicTitle: t.topicTitle,
    larkAppId: t.larkAppId,
    botName: getBotName(),
    enabled: t.enabled,
    createdAt: t.createdAt,
    lastRunAt: t.lastRunAt,
    nextRunAt: t.nextRunAt,
    lastStatus: t.lastStatus,
    lastError: t.lastError,
    repeat: t.repeat,
    untilDone: t.untilDone,
    runStats: t.runStats,
    notify: t.notify,
    ownerOpenId: t.ownerOpenId,
    deliver: t.deliver ?? 'origin',
    silent: t.silent,
    followActive: t.followActive === true ? true : undefined,
    model: t.model,
    reasoningEffort: t.reasoningEffort,
    ...schedulePreconditionProjection(t),
    feishuChatLink: feishuChatLink(t.chatId, getBotBrand(t.larkAppId)),
  };
}

ipcRoute('GET', '/api/schedules/calendars', requireBoundBot((_req, res) => {
  jsonRes(res, 200, listWorkCalendars(cachedLarkAppId));
}, NOT_BOUND_BODY.okFalse));

ipcRoute('GET', '/api/schedules', (_req, res) => {
  // Filter to tasks owned by this daemon's bot (multi-bot setups run one
  // daemon per bot — each only manages its own schedules).  belongsToOwner
  // falls through to "all tasks" when no owner filter is configured (tests).
  const all = scheduleStore.listTasks().filter(t => scheduler.belongsToOwner(t));
  jsonRes(res, 200, { schedules: all.map(composeScheduleRow) });
});

ipcRoute('GET', '/api/schedules/:id/logs', (req, res, p) => {
  const task = scheduleStore.getTask(p.id);
  if (!task || !scheduler.belongsToOwner(task)) {
    return jsonRes(res, 404, { ok: false, error: 'unknown_schedule' });
  }
  const appId = task.larkAppId ?? cachedLarkAppId;
  if (!appId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });

  const searchParams = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const rawLimit = Number.parseInt(searchParams.get('limit') ?? '', 10);
  const rawOffset = Number.parseInt(searchParams.get('offset') ?? '', 10);
  try {
    const result = queryScheduleRunLogs(p.id, {
      limit: Number.isFinite(rawLimit) ? rawLimit : 50,
      offset: Number.isFinite(rawOffset) ? rawOffset : 0,
    }, appId);
    return jsonRes(res, 200, result);
  } catch (err) {
    logger.error(
      `[schedule-run-log] query failed for task ${p.id}: ${ipcErrorText(err)}`,
    );
    return jsonRes(res, 500, { ok: false, error: 'schedule_run_logs_query_failed' });
  }
});

// Execute the current unsaved Dashboard draft without creating/updating a
// schedule. This route deliberately has no task id: it only reads the selected
// file (if any) and invokes the existing bounded Bash runner. Consequently it
// cannot dispatch a model, advance repeat/once accounting, or write task logs.
ipcRoute('POST', '/api/schedules/precondition/test', async (req, res) => {
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch {
    return jsonRes(res, 400, {
      ok: false,
      result: 'error',
      errorCode: 'invalid_json',
      error: 'Request body must be valid JSON',
      durationMs: 0,
      additionalPrompt: false,
    });
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return jsonRes(res, 400, {
      ok: false,
      result: 'error',
      errorCode: 'invalid_request',
      error: 'Request body must be an object',
      durationMs: 0,
      additionalPrompt: false,
    });
  }
  const draft = body as Record<string, unknown>;
  let workingDir = draft.workingDir;
  if (workingDir === undefined) {
    // An unsaved task has no directory yet: test where POST /api/schedules will put it.
    const resolved = resolveDashboardScheduleWorkingDir(
      cachedLarkAppId,
      typeof draft.chatId === 'string' && draft.chatId.trim() ? draft.chatId.trim() : undefined,
    );
    if (!resolved.ok) {
      return jsonRes(res, 400, {
        ok: false,
        result: 'error',
        errorCode: resolved.error,
        error: resolved.message ?? resolved.error,
        field: 'workingDir',
        durationMs: 0,
        additionalPrompt: false,
      });
    }
    workingDir = resolved.workingDir;
  }
  if (typeof workingDir !== 'string' || workingDir.trim().length === 0) {
    return jsonRes(res, 400, {
      ok: false,
      result: 'error',
      errorCode: 'invalid_working_dir',
      error: 'Scheduled task precondition requires a non-empty task working directory',
      field: 'workingDir',
      durationMs: 0,
      additionalPrompt: false,
    });
  }
  const checkedWorkingDir = validateWorkingDir(workingDir);
  if (!checkedWorkingDir.ok) {
    return jsonRes(res, 400, {
      ok: false,
      result: 'error',
      errorCode: 'invalid_working_dir',
      error: checkedWorkingDir.error,
      field: 'workingDir',
      durationMs: 0,
      additionalPrompt: false,
    });
  }

  let source: SchedulePreconditionSource;
  try {
    source = validateSchedulePreconditionSource(draft.source);
    if (source.kind === 'file') assertSchedulePreconditionFilePathTrusted(source.path);
  } catch (error) {
    return jsonRes(res, 400, {
      ok: false,
      result: 'error',
      errorCode: error instanceof SchedulePreconditionFileError ? error.code : 'invalid_source',
      error: ipcErrorText(error),
      field: 'source',
      durationMs: 0,
      additionalPrompt: false,
    });
  }

  const startedAt = Date.now();
  try {
    const script = source.kind === 'inline'
      ? source.script
      : readSchedulePreconditionFile(source.path, checkedWorkingDir.resolvedPath);
    const result = await runSchedulePrecondition(script, checkedWorkingDir.resolvedPath);
    return jsonRes(res, 200, {
      ok: true,
      result: result.decision,
      durationMs: Date.now() - startedAt,
      additionalPrompt: result.decision === 'pass' && result.additionalPrompt !== undefined,
    });
  } catch (error) {
    const expected = error instanceof SchedulePreconditionError
      || error instanceof SchedulePreconditionFileError;
    return jsonRes(res, expected ? 200 : 500, {
      ok: false,
      result: 'error',
      errorCode: expected ? error.code : 'precondition_test_failed',
      error: ipcErrorText(error),
      durationMs: Date.now() - startedAt,
      additionalPrompt: false,
    });
  }
});

ipcRoute('POST', '/api/schedules/:id/run',    (_req, res, p) => jsonRes(res, 200, scheduler.runNow(p.id)));
ipcRoute('POST', '/api/schedules/:id/pause',  (_req, res, p) => jsonRes(res, 200, scheduler.setEnabled(p.id, false)));
ipcRoute('POST', '/api/schedules/:id/resume', (_req, res, p) => jsonRes(res, 200, scheduler.setEnabled(p.id, true)));
// Backward-compatible route used by Lark cards and cached dashboard clients.
// Modern callers send an exact target; body-less legacy callers keep the
// historical toggle behavior, now cycling topic → top-level → fresh topic →
// dedicated task topic.
ipcRoute('POST', '/api/schedules/:id/delivery', async (req, res, p) => {
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  const task = scheduleStore.getTask(p.id);
  if (!task) return jsonRes(res, 200, { ok: false, error: 'not_found' });
  const effectiveAppId = task.larkAppId ?? cachedLarkAppId;
  if (!effectiveAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  const requested = body && typeof body === 'object'
    ? (body as Record<string, unknown>).executionPosition
    : undefined;
  if (requested !== undefined) {
    if (requested !== 'top-level' && requested !== 'topic' && requested !== 'new-topic' && requested !== 'task') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_execution_position', field: 'executionPosition' });
    }
    const result = updateTaskWithOptionalPrecondition(
      p.id,
      { executionPosition: requested },
      effectiveAppId,
    );
    return jsonRes(res, 200, result.ok ? { ...result, executionPosition: requested } : result);
  }
  return jsonRes(res, 200, toggleTaskDeliveryWithPrecondition(p.id, effectiveAppId));
});

type DashboardScheduleWorkingDir =
  | { ok: true; workingDir: string }
  | { ok: false; error: 'invalid_working_dir' | 'schedule_working_dir_unavailable'; message?: string };

/** Resolve the cwd shared by the Dashboard form and create route. An explicit
 * request wins; otherwise the primary target chat's oncall binding wins over
 * the Bot's effective default. Every selected value must already be a real
 * directory: a schedule must not be persisted in a state that can never run. */
function resolveDashboardScheduleWorkingDir(
  larkAppId: string,
  chatId?: string,
  explicit?: unknown,
): DashboardScheduleWorkingDir {
  let raw: unknown = explicit;
  if (raw === undefined) {
    raw = (chatId ? findOncallChat(larkAppId, chatId)?.workingDir : undefined)
      ?? effectiveDefaultWorkingDir(getBot(larkAppId).config);
  }
  if (raw === undefined) return { ok: false, error: 'schedule_working_dir_unavailable' };
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'invalid_working_dir' };
  const checked = validateWorkingDir(raw);
  return checked.ok
    ? { ok: true, workingDir: checked.resolvedPath }
    : { ok: false, error: 'invalid_working_dir', message: checked.error };
}

// Create a new scheduled task from the dashboard. chatIds selects one or more
// chats owned by this bot; legacy clients may keep sending only chatId.
/** The person a Dashboard schedule write is recorded as (see
 *  core/dashboard-schedule-creator), or undefined when the write keeps the
 *  token-login attribution. Every outcome is logged: this decides whose
 *  identity the task will later run with. */
async function dashboardScheduleCreator(
  req: IncomingMessage,
  appId: string,
  chatId: string,
  action: 'create' | 'update',
  taskId?: string,
): Promise<{ openId: string; unionId: string } | undefined> {
  const unionId = dashboardCreatorFromRequest(
    isTrustedHostIpcRequest(req),
    req.headers[DASHBOARD_SCHEDULE_CREATOR_HEADER],
  );
  if (!unionId) return undefined;
  const creator = await resolveDashboardScheduleCreator({
    appId,
    chatId,
    unionId,
    resolveOpenId: async (app, union) => {
      const resolved = await resolveTargetAppOpenId(app, union);
      return resolved.status === 'resolved' ? resolved.openId : undefined;
    },
    canOperate: (app, chat, openId, union) => canOperate(app, chat, openId, union),
  });
  const subject = `action=${action} app=${appId}${taskId ? ` task=${taskId}` : ''} chat=${chatId} union=${unionId}`;
  if (!creator.ok) {
    logger.warn(`[schedule-creator] dashboard feishu login not recorded (${creator.reason}) ${subject}`);
    return undefined;
  }
  logger.info(`[schedule-creator] dashboard feishu login recorded as creator ${subject} open=${creator.openId}`);
  return { openId: creator.openId, unionId: creator.unionId };
}

/**
 * The verified initiator of a Dashboard workflow request on THIS daemon's bot
 * (design 2026-11-03 workflow-dashboard-orchestration §7.1, I1–I5; see
 * core/workflow-initiator). Every Dashboard workflow write that names an
 * initiator goes through this one function. Only this bot's own app resolves
 * the person; a refusal never falls back to the bot owner.
 */
async function dashboardWorkflowInitiator(req: IncomingMessage): Promise<WorkflowInitiatorResolution> {
  const result = await resolveDashboardWorkflowInitiator(
    {
      source: req.headers[DASHBOARD_INITIATOR_SOURCE_HEADER],
      unionId: req.headers[DASHBOARD_INITIATOR_UNION_HEADER],
    },
    {
      appId: cachedLarkAppId,
      featureEnabled: isWorkflowFeatureEnabled() && workflowNodeExecutorMode() === 'bot',
      trustedHost: isTrustedHostIpcRequest(req),
      ownerOpenId: getOwnerOpenId,
      resolveOpenId: resolveTargetAppOpenId,
      canOperate: (app, openId, union) => canOperate(app, undefined, openId, union),
    },
  );
  const source = req.headers[DASHBOARD_INITIATOR_SOURCE_HEADER];
  if (result.ok) {
    logger.info(`[workflow-initiator] app=${cachedLarkAppId} source=${result.initiator.source} open=${result.initiator.openId}`);
  } else if (result.error !== 'feature_disabled') {
    logger.warn(`[workflow-initiator] refused (${result.error}) app=${cachedLarkAppId} source=${typeof source === 'string' ? source : '?'}`);
  }
  return result;
}

// Who the Dashboard login initiates a workflow as on this bot, or why nobody.
// Body `{ larkAppId }` is the bot the Dashboard routed to; answering for
// another one would let a mis-routed request pass the gate under the wrong
// app. POST with a body for the platform-routing reason in
// core/workflow-initiator.
ipcRoute('POST', WORKFLOW_INITIATOR_PATH, requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson(req, res);
  if (body === BAD_JSON) return;
  const asked = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).larkAppId
    : undefined;
  if (asked !== cachedLarkAppId) {
    return jsonRes(res, 409, { ok: false, error: 'bot_mismatch', retryable: false });
  }
  const result = await dashboardWorkflowInitiator(req);
  if (!result.ok) return jsonRes(res, result.status, initiatorFailureBody(result));
  return jsonRes(res, 200, { ok: true, initiator: result.initiator });
}, NOT_BOUND_BODY.okFalse));

// Dashboard workflow drafts (design 2026-11-03 workflow-dashboard-orchestration
// D2): routes and service live in core/workflow-draft-daemon; every write
// resolves the initiator through dashboardWorkflowInitiator above.
registerWorkflowDraftIpcRoutes(ipcRoute, {
  appId: () => cachedLarkAppId,
  featureEnabled: () => isWorkflowFeatureEnabled() && workflowNodeExecutorMode() === 'bot',
  trustedHost: isTrustedHostIpcRequest,
  resolveInitiator: dashboardWorkflowInitiator,
  service: workflowDraftService,
  readJsonBody: (req) => readJsonBody(req, 1024 * 1024),
  jsonRes,
});

/** The drafts' clarify sessions over this daemon's headless sessions. */
export function productionWorkflowDraftClarifier(): DraftClarifier {
  return createProductionDraftClarifier({
    activeSessions: getActiveSessionsRegistry,
    createHeadlessSession: (active, args) => withBotTurnAdmission(args.larkAppId, () => createHeadlessSession(active, undefined, args)),
    triggerSessionTurn,
    // In-process: the draft's failure panel shows the raw error and screen.
    lookupTriggerResult: (sessionId, triggerId) => {
      const result = buildAsyncTriggerLookupResponse(sessionId, triggerId, { includeFailureDiagnostics: true });
      if (result.state === 'running') scheduleWorkflowAsyncRecovery(sessionId, triggerId);
      return result;
    },
    sessionStatus: (sessionId) => (findActiveBySessionId(sessionId)?.session ?? sessionStore.getOwnedSession(sessionId))?.status,
    suspendWorker,
    isSuspendable: (ds) => isSuspendableBackendType(ds.initConfig?.backendType),
    canRetireWorker: (ds) => !isRemoteBackendSession(ds) && !isSessionTransferring(ds) && !hasProtectedSessionMutationOwnership(ds),
    killWorker: (ds) => killWorker(ds),
    lifecycleInFlight: isSessionLifecycleInFlight,
    closeSession: (sessionId) => closeSessionForBackgroundCleanup(sessionId, 'workflow draft clarify session'),
    deleteHeadlessRecord: (headlessId) => { deleteHeadlessSession(headlessId); },
  });
}

/** The drafts' projects: this bot's effective default dir, else the same
 *  candidates the Feishu repo picker card offers a new topic. */
export function productionWorkflowDraftProjects(larkAppId: string): WorkflowDraftProjects {
  return {
    defaultDir: () => {
      const dir = effectiveDefaultWorkingDir(getBot(larkAppId).config);
      return dir ? resolvePath(expandHome(dir)) : undefined;
    },
    candidates: () => {
      const scanDirs = getProjectScanDirsForBot(larkAppId).filter((dir) => existsSync(dir));
      if (scanDirs.length === 0) return [];
      return scanMultipleProjects(scanDirs, 3, repoPickerScanOptions())
        .map(({ path, name, type, branch }) => ({ path, name, type, ...(branch ? { branch } : {}) }));
    },
    sessionDir: (sessionId) => findActiveBySessionId(sessionId)?.workingDir ?? sessionStore.getOwnedSession(sessionId)?.workingDir,
  };
}

/**
 * 拉群开始 第 4 步 (design 2026-11-03 workflow-dashboard-orchestration §4.5,
 * E7): move a draft's clarify session into the main topic — the same
 * transferSession + headless metadata as `POST /api/headless/sessions/:id/bind`
 * (thread scope, no replay: the launch posts its own summary). Already bound
 * there → ok (a resumed launch). A session that is not active any more is
 * reported unavailable; anything else (busy, …) is retried later.
 */
export function productionWorkflowDraftSessionBinder(): DraftLaunchDeps['bindSession'] {
  return async ({ sessionId, headlessId, chatId, rootMessageId }) => {
    const live = findActiveBySessionId(sessionId);
    if (live && live.session.chatId === chatId && live.session.rootMessageId === rootMessageId) return { ok: true };
    const result = await transferSession(sessionId, chatId, rootMessageId, 'group', 'thread');
    if (!result.ok) {
      if (result.error === 'same_anchor') return { ok: true };
      return { ok: false, error: result.error, unavailable: result.error === 'session_not_active' };
    }
    const record = findHeadlessRecordForThisDaemon(headlessId ?? sessionId);
    if (record && record.sessionId === sessionId) {
      recordHeadlessBinding(record, { boundAt: new Date().toISOString(), chatId, rootMessageId, scope: 'thread' });
    }
    return { ok: true };
  };
}

ipcRoute('POST', '/api/schedules', requireBoundBot(async (req, res) => {
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  if (body === null || typeof body !== 'object') {
    return jsonRes(res, 400, { ok: false, error: 'body_must_be_object' });
  }
  const b = body as Record<string, unknown>;
  // Runtime validation — never trust the TS cast alone.
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  const schedule = typeof b.schedule === 'string' ? b.schedule.trim() : '';
  const prompt = typeof b.prompt === 'string' ? b.prompt : '';
  const chatTargets = parseScheduleChatTargets(b, true)!;
  const rootMessageId = typeof b.rootMessageId === 'string' ? b.rootMessageId.trim() : '';
  let calendar: string | undefined;
  try { calendar = normalizeCalendarBinding(b.calendar); }
  catch { return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'calendar' }); }
  let calendarDayType: import('../services/work-calendar.js').CalendarDayType;
  try { calendarDayType = normalizeCalendarDayType(b.calendarDayType); }
  catch { return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'calendarDayType' }); }
  const precondition = parseSchedulePreconditionWrite(b, 'create');
  if (!precondition.ok) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: precondition.field });
  }
  // Validate silent type — if present, must be boolean (no silent degradation).
  let silent = false;
  if (b.silent !== undefined) {
    if (typeof b.silent !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'silent' });
    }
    silent = b.silent;
  }
  // followActive — if present, must be boolean; topic-only (scheduler.addTask
  // rejects the rest with follow_active_requires_topic).
  let followActive = false;
  if (b.followActive !== undefined) {
    if (typeof b.followActive !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'followActive' });
    }
    followActive = b.followActive;
  }
  // 用 `cachedLarkAppId` 校验，与下面落盘的 `larkAppId: cachedLarkAppId` 是同一个
  // 值：任务归哪个 bot，就必须用那个 bot 的 CLI 判定模型/强度是否可用。表单虽然能
  // 选 bot，但 POST 目前不接受 body 里的 larkAppId，所以两者恒等。若将来放开，这两
  // 处必须一起改，否则会变成「用 A bot 的 CLI 去校验 B bot 的任务」。
  const modelWrite = parseScheduleModelWrite(b, cachedLarkAppId, 'create');
  if (!modelWrite.ok) {
    return jsonRes(res, 400, { ok: false, error: modelWrite.error, field: modelWrite.field });
  }
  let executionPosition: ScheduleExecutionPosition = 'top-level';
  if (b.executionPosition !== undefined) {
    if (b.executionPosition !== 'top-level' && b.executionPosition !== 'topic' && b.executionPosition !== 'new-topic' && b.executionPosition !== 'task') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_execution_position', field: 'executionPosition' });
    }
    executionPosition = b.executionPosition;
  }
  const topicTitle = typeof b.topicTitle === 'string' ? b.topicTitle.trim() : '';
  if (b.topicTitle !== undefined && typeof b.topicTitle !== 'string') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'topicTitle' });
  }
  if (Array.from(topicTitle).length > 200) {
    return jsonRes(res, 400, { ok: false, error: 'topic_title_too_long', field: 'topicTitle' });
  }
  // Legacy clients sending deliver:new-topic retain the historical meaning:
  // open a fresh topic/session on every run.
  let deliver: 'origin' | 'new-topic' = 'origin';
  if (b.deliver !== undefined) {
    if (b.deliver !== 'origin' && b.deliver !== 'new-topic') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_deliver', field: 'deliver' });
    }
    deliver = b.deliver;
    if (b.executionPosition === undefined && deliver === 'new-topic') executionPosition = 'new-topic';
  }
  // Validate required fields are present AND non-empty after trim.
  if (!name) return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'name' });
  if (!schedule) return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'schedule' });
  if (!prompt.trim()) return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'prompt' });
  if (!chatTargets.ok) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: chatTargets.field });
  }
  const { chatId, chatIds } = chatTargets;
  if (executionPosition === 'topic' && chatIds.length > 1) {
    return jsonRes(res, 400, {
      ok: false,
      error: 'multiple_chats_topic_unsupported',
      field: 'chatIds',
    });
  }
  if (executionPosition === 'task' && chatIds.length > 1) {
    return jsonRes(res, 400, {
      ok: false,
      error: 'multiple_chats_task_unsupported',
      field: 'chatIds',
    });
  }
  if (executionPosition === 'topic' && !rootMessageId) {
    return jsonRes(res, 400, { ok: false, error: 'topic_root_required', field: 'rootMessageId' });
  }
  // The dedicated task topic is materialised lazily on first fire; a client-
  // supplied root would only adopt a foreign topic into the task session.
  if (executionPosition === 'task' && rootMessageId) {
    return jsonRes(res, 400, { ok: false, error: 'task_root_not_user_settable', field: 'rootMessageId' });
  }
  const workingDir = resolveDashboardScheduleWorkingDir(cachedLarkAppId, chatId, b.workingDir);
  if (!workingDir.ok) {
    return jsonRes(res, 400, {
      ok: false,
      error: workingDir.error,
      field: 'workingDir',
      ...(workingDir.message ? { message: workingDir.message } : {}),
    });
  }
  // Note: bot↔chat membership is intentionally NOT validated here.
  // listChatBotMembers returns [] both when the API is unavailable and when
  // no bot has been observed in the chat yet, so we cannot reliably tell
  // "bot not in chat" (should 400) from "unknown" (should fail-open).
  // A task whose bot is not in the target chat will fail at fire time with
  // a clear lastError, which is the pre-existing behavior for CLI-created
  // tasks. Adding a flaky gate here would block valid creates.
  try {
    // Signed in through the platform with Feishu: that person is the creator.
    // Otherwise (token login, or the person cannot operate this bot) keep the
    // historical attribution to the bot owner below.
    const dashboardCreator = await dashboardScheduleCreator(req, cachedLarkAppId, chatId, 'create');
    let ownerOpenId = dashboardCreator?.openId ?? getOwnerOpenId(cachedLarkAppId);
    let ownerUnionId: string | undefined = dashboardCreator?.unionId;
    if (!dashboardCreator && ownerOpenId) {
      const deploymentOwnerUnionId = getDeploymentIdentity(config.session.dataDir).ownerUnionId;
      const bot = getBot(cachedLarkAppId);
      // The deployment identity is tenant-stable, but it is authoritative for
      // this app only after the live allowlist resolution maps that exact
      // union_id back to the same open_id selected as owner.
      if (deploymentOwnerUnionId
        && bot.rawAllowedUserResolution.get(deploymentOwnerUnionId) === ownerOpenId) {
        ownerUnionId = deploymentOwnerUnionId;
      }
    }
    const task = createTaskWithOptionalPrecondition({
      name,
      schedule,
      prompt,
      workingDir: workingDir.workingDir,
      chatId,
      chatIds: chatIds.length > 1 ? chatIds : undefined,
      // Only topic execution retains a root anchor; at top-level/new-topic the
      // root is dropped so it can never pull execution back into the topic the
      // schedule was created from (e.g. an adopted one).
      rootMessageId: executionPosition === 'topic' ? (rootMessageId || undefined) : undefined,
      scope: executionPosition === 'topic' || executionPosition === 'task' ? 'thread' : 'chat',
      executionPosition,
      topicTitle: topicTitle || undefined,
      chatType: 'group',
      larkAppId: cachedLarkAppId,
      // The Feishu-login person, else the bot owner (token login: the dashboard
      // is local + token-protected). Either way the daemon re-checks the
      // creator is still allowed at every run (scheduled-turn-provenance).
      owner: ownerOpenId
        ? { kind: 'human', openId: ownerOpenId, unionId: ownerUnionId }
        : { kind: 'ownerless' },
      deliver,
      silent,
      followActive: followActive || undefined,
      calendar,
      calendarDayType,
      model: modelWrite.model ?? undefined,
      reasoningEffort: modelWrite.reasoningEffort ?? undefined,
    }, cachedLarkAppId, precondition.create);
    dashboardEventBus.publish({ type: 'schedule.created', body: { schedule: composeScheduleRow(task) } });
    jsonRes(res, 200, { ok: true, task: composeScheduleRow(task) });
  } catch (err) {
    const msg = ipcErrorText(err);
    jsonRes(res, 400, { ok: false, error: msg });
  }
}, NOT_BOUND_BODY.okFalse));

// Update editable fields of an existing task. Execution position is explicit;
// topic execution requires a retained/provided topic root message id.
ipcRoute('PATCH', '/api/schedules/:id', async (req, res, p) => {
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'invalid_json' }); }
  if (body === null || typeof body !== 'object') {
    return jsonRes(res, 400, { ok: false, error: 'body_must_be_object' });
  }
  const b = body as Record<string, unknown>;
  const updates: {
    name?: string; prompt?: string; schedule?: string; calendar?: string | null;
    calendarDayType?: import('../services/work-calendar.js').CalendarDayType | null;
    deliver?: 'origin' | 'new-topic'; silent?: boolean;
    executionPosition?: ScheduleExecutionPosition; rootMessageId?: string; topicTitle?: string;
    chatId?: string; chatIds?: readonly string[] | null;
    model?: string | null; reasoningEffort?: ScheduleReasoningEffort | null;
    creator?: { openId: string; unionId: string };
  } = {};
  const chatTargets = parseScheduleChatTargets(b, false);
  if (chatTargets && !chatTargets.ok) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: chatTargets.field });
  }
  if (chatTargets?.ok) {
    updates.chatId = chatTargets.chatId;
    updates.chatIds = chatTargets.chatIds.length > 1 ? chatTargets.chatIds : null;
  }
  if (b.calendar !== undefined) {
    try { updates.calendar = normalizeCalendarBinding(b.calendar) ?? null; }
    catch { return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'calendar' }); }
  }
  if (b.calendarDayType !== undefined) {
    try { updates.calendarDayType = normalizeCalendarDayType(b.calendarDayType); }
    catch { return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'calendarDayType' }); }
  }
  const precondition = parseSchedulePreconditionWrite(b, 'update');
  if (!precondition.ok) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: precondition.field });
  }
  // If a field is present, it must be the correct type and (for strings)
  // non-empty after trim — otherwise 400, never silently ignore.
  if (b.name !== undefined) {
    if (typeof b.name !== 'string' || !b.name.trim()) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'name' });
    }
    updates.name = b.name.trim();
  }
  if (b.prompt !== undefined) {
    if (typeof b.prompt !== 'string' || !b.prompt.trim()) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'prompt' });
    }
    updates.prompt = b.prompt;
  }
  if (b.schedule !== undefined) {
    if (typeof b.schedule !== 'string' || !b.schedule.trim()) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'schedule' });
    }
    updates.schedule = b.schedule.trim();
  }
  if (b.deliver !== undefined) {
    if (b.deliver !== 'origin' && b.deliver !== 'new-topic') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_deliver', field: 'deliver' });
    }
    updates.deliver = b.deliver;
  }
  if (b.executionPosition !== undefined) {
    if (b.executionPosition !== 'top-level' && b.executionPosition !== 'topic' && b.executionPosition !== 'new-topic' && b.executionPosition !== 'task') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_execution_position', field: 'executionPosition' });
    }
    updates.executionPosition = b.executionPosition;
  }
  if (b.rootMessageId !== undefined) {
    if (typeof b.rootMessageId !== 'string') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'rootMessageId' });
    }
    updates.rootMessageId = b.rootMessageId.trim();
  }
  if (b.topicTitle !== undefined) {
    if (typeof b.topicTitle !== 'string') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'topicTitle' });
    }
    const topicTitle = b.topicTitle.trim();
    if (Array.from(topicTitle).length > 200) {
      return jsonRes(res, 400, { ok: false, error: 'topic_title_too_long', field: 'topicTitle' });
    }
    updates.topicTitle = topicTitle;
  }
  if (b.silent !== undefined) {
    if (typeof b.silent !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_field', field: 'silent' });
    }
    updates.silent = b.silent;
  }
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  if (b.model !== undefined || b.reasoningEffort !== undefined) {
    // The pairing is judged on the task as it will END UP, so an edit touching
    // only one half is still checked against the other half already stored.
    const existing = scheduleStore.getTask(p.id, cachedLarkAppId);
    const modelWrite = parseScheduleModelWrite(b, cachedLarkAppId, 'update', existing);
    if (!modelWrite.ok) {
      return jsonRes(res, 400, { ok: false, error: modelWrite.error, field: modelWrite.field });
    }
    if (modelWrite.model !== undefined) updates.model = modelWrite.model;
    if (modelWrite.reasoningEffort !== undefined) updates.reasoningEffort = modelWrite.reasoningEffort;
  }
  // The chat the creator check runs against comes from the host authority;
  // schedules.json is writable from inside a sandbox.
  const existingTask = scheduler.getRuntimeTask(p.id, cachedLarkAppId);
  if (existingTask && !scheduler.taskAcceptsRecordedCreator(p.id, cachedLarkAppId)) {
    // Delegated task, or creator captured under another app: a Dashboard edit
    // here leaves who it runs as untouched (see taskAcceptsRecordedCreator).
    if (dashboardCreatorFromRequest(isTrustedHostIpcRequest(req), req.headers[DASHBOARD_SCHEDULE_CREATOR_HEADER])) {
      logger.warn(`[schedule-creator] dashboard feishu login not recorded (task_keeps_identity) action=update app=${cachedLarkAppId} task=${p.id}`);
    }
  } else if (existingTask) {
    const creator = await dashboardScheduleCreator(
      req, cachedLarkAppId, updates.chatId ?? existingTask.chatId, 'update', p.id,
    );
    if (creator) updates.creator = creator;
  }
  let result;
  try {
    result = updateTaskWithOptionalPrecondition(
      p.id,
      updates,
      cachedLarkAppId,
      precondition.update,
    );
  } catch (err) {
    if (err instanceof Error && err.message === 'schedule_precondition_not_configured') {
      return jsonRes(res, 400, {
        ok: false,
        error: 'invalid_field',
        field: 'preconditionEnabled',
      });
    }
    if (err instanceof SchedulePreconditionFileError) {
      return jsonRes(res, 400, {
        ok: false,
        error: 'invalid_field',
        field: 'preconditionFilePath',
      });
    }
    logger.error(`[schedule-precondition] authenticated update failed for task ${p.id}`);
    return jsonRes(res, 500, {
      ok: false,
      error: 'schedule_precondition_update_failed',
    });
  }
  if (!result.ok) return jsonRes(res, 400, result);
  const task = result.task ?? scheduleStore.getTask(p.id);
  if (task && (updates.calendar !== undefined || updates.calendarDayType !== undefined)) {
    const row = composeScheduleRow(task);
    dashboardEventBus.publish({ type: 'schedule.updated', body: { id: p.id, patch: {
      calendar: row.calendar ?? null, calendarDayType: row.calendarDayType ?? null,
      calendarCheck: row.calendarCheck ?? null, nextEligibleRunAt: row.nextEligibleRunAt ?? null,
    } } });
  }
  if (precondition.supplied) {
    const projection: ReturnType<typeof schedulePreconditionProjection> = task
      ? schedulePreconditionProjection(task)
      : { hasPrecondition: false as const };
    dashboardEventBus.publish({
      type: 'schedule.updated',
      body: {
        id: p.id,
        // JSON `null` clear markers are event-only: merge-based consumers must
        // drop the previous source when a condition is cleared or changes kind.
        // Snapshot rows omit fields that do not apply.
        patch: {
          ...projection,
          preconditionSource: projection.preconditionSource ?? null,
          preconditionScript: projection.preconditionScript ?? null,
          preconditionFilePath: projection.preconditionFilePath ?? null,
        },
      },
    });
  }
  jsonRes(res, 200, { ok: true, task: task ? composeScheduleRow(task) : undefined });
});

// Delete a scheduled task.
ipcRoute('DELETE', '/api/schedules/:id', requireBoundBot((_req, res, p) => {
  try {
    jsonRes(res, 200, removeTaskWithPrecondition(p.id, cachedLarkAppId));
  } catch (err) {
    jsonRes(res, 500, { ok: false, error: ipcErrorText(err) });
  }
}, NOT_BOUND_BODY.okFalse));

async function handleTriggerIpc(req: IncomingMessage, res: ServerResponse, endpoint: 'ordinary' | 'owner' | 'host' | 'owner-union' | 'webhook-user' | 'webhook-agent' | 'webhook-user-agent'): Promise<void> {
  const ownerActorEndpoint = endpoint === 'owner';
  // owner-union carries `actorUnionId`, plus any host field the request also needs.
  const ownerUnionEndpoint = endpoint === 'owner-union';
  const webhookUser = endpoint === 'webhook-user' || endpoint === 'webhook-user-agent';
  const connectorAgentEndpoint = endpoint === 'webhook-agent' || endpoint === 'webhook-user-agent';
  const hostFieldsEndpoint = endpoint === 'host' || ownerUnionEndpoint || webhookUser;
  if ((ownerActorEndpoint || hostFieldsEndpoint || connectorAgentEndpoint) && !isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, { ok: false, errorCode: 'actor_not_allowed' });
  }
  let webhookChatScope: string[] | undefined;
  if (webhookUser && req.headers[webhookChatScopeHeader] !== undefined) {
    try {
      const raw = req.headers[webhookChatScopeHeader];
      const scope: unknown = typeof raw === 'string' ? JSON.parse(raw) : undefined;
      if (!isWebhookChatScope(scope)) throw new Error('invalid scope');
      webhookChatScope = scope;
    } catch {
      return jsonRes(res, 400, { ok: false, errorCode: 'bad_request', error: 'invalid webhook chat scope' });
    }
  }
  const activeSessions = getActiveSessionsRegistry();
  if (!activeSessions) return jsonRes(res, 503, { ok: false, errorCode: 'trigger_failed', error: 'active session registry unavailable' });
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch {
    return jsonRes(res, 400, { ok: false, errorCode: 'bad_json', error: 'invalid JSON body' });
  }
  let connectorAgent: ConnectorAgent | undefined;
  if (connectorAgentEndpoint) {
    try {
      if (!body || typeof body !== 'object' || !('agent' in body) || !('trigger' in body)) throw new Error('configured webhook agent required');
      const agent = body.agent;
      const kind = agent && typeof agent === 'object' && 'kind' in agent ? agent.kind : undefined;
      if (kind === 'template-replay-only') connectorAgent = { kind };
      else if (kind === 'explicit-template') connectorAgent = { kind, ...parseAlias(agent) };
      else connectorAgent = parseEntryAgent(agent);
      if (!connectorAgent) throw new Error('configured webhook agent required');
      body = body.trigger;
    } catch (error) {
      return jsonRes(res, 400, { ok: false, errorCode: 'bad_request', error: String(error) });
    }
  }
  const valid = validateTriggerRequest(body, webhookUser, endpoint === 'host');
  if (!valid.ok) return jsonRes(res, valid.status, valid.body);
  const { env: triggerEnv, ...options } = valid.request.options ?? {};
  if (connectorAgentEndpoint && (valid.request.source.type !== 'webhook' || !valid.request.source.connectorId || valid.request.target.kind !== 'turn')) {
    return jsonRes(res, 400, { ok: false, errorCode: 'bad_request', error: 'webhook agent requires a turn from a configured connector' });
  }
  if (!hostFieldsEndpoint && ownerActorEndpoint !== (valid.request.actor === 'owner')) {
    return jsonRes(res, 403, { ok: false, errorCode: 'actor_not_allowed' });
  }
  // The Dashboard sends `actorUnionId` here so an older daemon, which would
  // ignore the field and act as the owner anyway, answers 404 instead.
  if (ownerUnionEndpoint && valid.request.actorUnionId === undefined) {
    return jsonRes(res, 403, { ok: false, errorCode: 'actor_not_allowed' });
  }
  // Host-only fields live on a distinct route so mixed-version fleets fail
  // closed in BOTH directions: an old daemon returns 404 for /api/trigger/host,
  // while an old Dashboard forwarding to this ordinary route gets 403 here.
  if (valid.request.options?.workingDir !== undefined && !hostFieldsEndpoint) {
    return jsonRes(res, 403, { ok: false, errorCode: 'working_dir_not_allowed' });
  }
  if (valid.request.runAs !== undefined && !hostFieldsEndpoint) {
    return jsonRes(res, 403, { ok: false, errorCode: 'run_as_not_allowed' });
  }
  if (valid.request.target.botId && valid.request.target.botId !== cachedLarkAppId) {
    return jsonRes(res, 400, {
      ok: false,
      errorCode: 'bot_not_found',
      error: `request target botId ${valid.request.target.botId} does not match daemon ${cachedLarkAppId}`,
    });
  }
  // Plan B: a VC meeting agent is an ordinary chat-scope session, so the generic
  // trigger endpoint may address it like any session (botmux send / dashboard).
  // Meeting transcript deliveries still flow through their own fenced delivery
  // path — this endpoint only ever carries ordinary user-initiated turns.
  try {
    if (valid.request.target.kind === 'workflow') {
      return jsonRes(res, 410, {
        ok: false,
        errorCode: 'legacy_workflow_retired',
        error: 'v2 workflow trigger targets are retired; migrate the definition and run it through /workflow',
      });
    }
    const activeSessions = getActiveSessionsRegistry();
    if (!activeSessions) {
      return jsonRes(res, 503, {
        ok: false,
        errorCode: 'trigger_failed',
        error: 'active session registry unavailable',
      });
    }
    // Keep environment values out of the request used to build prompts and audit events.
    const request = triggerEnv ? { ...valid.request, options } : valid.request;
    const result = await triggerSessionTurn(request, {
      larkAppId: cachedLarkAppId, activeSessions,
      triggerEnv,
      externalRequest: isExternallySubmittedTriggerSource(valid.request.source),
      verifiedUserWebhook: webhookUser,
      webhookChatScope,
      connectorAgent,
      webhookCredentialProof: webhookUser && typeof req.headers[webhookCredentialProofHeader] === 'string'
        ? req.headers[webhookCredentialProofHeader] : undefined,
      resolveRunAs: (chatId: string, runAs: string) => webhookUser && webhookChatScope !== undefined
        ? resolveWebhookUserIdentity(cachedLarkAppId, runAs)
        : resolveRunAs(cachedLarkAppId, chatId, runAs),
    });
    const status = result.ok
      ? 200
      // An idempotent retry that resolves to a durable `failed` async state is a
      // successful HTTP call reporting a terminal outcome (like a 200 completed/
      // queued), not a request error — surface it 200 so the caller reads `state`.
      : result.state === 'failed'
        ? 200
      : result.errorCode === 'idempotency_conflict' || result.errorCode === 'trigger_env_mismatch'
        || result.errorCode === 'agent_template_conflict'
        ? 409
      : (ownerActorEndpoint || (hostFieldsEndpoint && valid.request.actor === 'owner')) && result.errorCode === 'session_not_runnable'
        ? 409
      : result.errorCode === 'bot_not_in_chat' || result.errorCode === 'owner_unresolved' || result.errorCode === 'owner_mismatch'
        || result.errorCode === 'run_as_not_allowed' || result.errorCode === 'run_as_unresolved' || result.errorCode === 'chat_not_allowed'
        ? 403
        : result.errorCode === 'webhook_tool_credential_unavailable' || result.errorCode === 'bot_chat_membership_unverified'
          ? 503
        : result.errorCode === 'session_not_found'
          ? 404
        : result.errorCode === 'wait_timeout'
          ? 504
        : result.errorCode === 'target_required' || result.errorCode === 'bad_request'
          ? 400
          : 500;
    return jsonRes(res, status, result);
  } catch (e: any) {
    return jsonRes(res, 500, { ok: false, errorCode: 'trigger_failed', error: triggerEnv ? 'Trigger with environment overrides failed' : e?.message ?? String(e) });
  }
}

const unboundTriggerResponse = { ok: false, errorCode: 'bot_not_found', error: 'larkAppId_not_set' };
ipcRoute('POST', '/api/trigger', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'ordinary'), unboundTriggerResponse));
ipcRoute('POST', '/api/trigger/owner', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'owner'), unboundTriggerResponse));
ipcRoute('POST', '/api/trigger/host', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'host'), unboundTriggerResponse));
ipcRoute('POST', '/api/trigger/owner-union', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'owner-union'), unboundTriggerResponse));
ipcRoute('POST', '/api/trigger/webhook-user', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'webhook-user'), unboundTriggerResponse));
ipcRoute('POST', '/api/trigger/webhook-template', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'webhook-agent'), unboundTriggerResponse));
ipcRoute('POST', '/api/trigger/webhook-user-template', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'webhook-user-agent'), unboundTriggerResponse));
ipcRoute('POST', '/api/trigger/webhook-agent', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'webhook-agent'), unboundTriggerResponse));
ipcRoute('POST', '/api/trigger/webhook-user-agent', requireBoundBot((req, res) => handleTriggerIpc(req, res, 'webhook-user-agent'), unboundTriggerResponse));

// ─── Exact chat grants (talk-only) ─────────────────────────────────────────

/**
 * Apply/read/revoke a receiver-scoped chatGrant. The receiver identity comes
 * from this daemon's cached larkAppId, never from the caller. The body repeats
 * it only as an anti-misrouting assertion (e.g. a stale daemon descriptor).
 *
 * This permission write is loopback-HMAC protected: a sandboxed worker that
 * merely discovers an ipcPort must not be able to grant itself access.
 */
ipcRoute('POST', '/api/grants/chat', async (req, res) => {
  const localPort = req.socket.localPort;
  const authBind = localPort ? cliAuthBind('POST', '/api/grants/chat', localPort) : undefined;
  if (!authBind || !tokenRouteAuthorized(req, authBind)) {
    return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  }
  if (!cachedLarkAppId) {
    return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  }
  const body = await readJsonBodyOrBadJson<{
    operation?: unknown;
    receiverLarkAppId?: unknown;
    chatId?: unknown;
    subjectOpenIds?: unknown;
    subjectLarkAppIds?: unknown;
    quota?: unknown;
    durationMs?: unknown;
  }>(req, res);
  if (body === BAD_JSON) return;
  if (body.receiverLarkAppId !== cachedLarkAppId) {
    return jsonRes(res, 409, {
      ok: false,
      error: 'receiver_mismatch',
      receiverLarkAppId: cachedLarkAppId,
    });
  }
  const hasSubjectOpenIds = Object.prototype.hasOwnProperty.call(body, 'subjectOpenIds');
  const hasSubjectLarkAppIds = Object.prototype.hasOwnProperty.call(body, 'subjectLarkAppIds');
  if (hasSubjectOpenIds === hasSubjectLarkAppIds) {
    return jsonRes(res, 400, {
      ok: false,
      error: 'exactly_one_subject_identity_required',
      message: 'Provide exactly one of subjectOpenIds or subjectLarkAppIds',
    });
  }
  if (hasSubjectLarkAppIds && body.operation !== 'grant' && body.operation !== 'resolve') {
    return jsonRes(res, 400, {
      ok: false,
      error: 'subject_lark_app_ids_grant_only',
      message: 'subjectLarkAppIds may only be used with operation=grant or resolve',
    });
  }
  // Optional quota/validity window. Absent keys keep the legacy CLI wire shape
  // exactly (no quota/expiry written); 'unlimited'/'permanent'/'' normalize to
  // undefined and are likewise omitted. Illegal option strings are rejected
  // before the service runs. durationMs is relative; the service computes the
  // absolute expiresAt to avoid client clock skew.
  const grantExtras: { quota?: number; durationMs?: number } = {};
  if (Object.prototype.hasOwnProperty.call(body, 'quota')) {
    const quota = normalizeGrantQuotaOption(body.quota);
    if (quota === null) return jsonRes(res, 400, { ok: false, error: 'invalid_quota' });
    if (quota !== undefined) grantExtras.quota = quota;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'durationMs')) {
    const durationMs = normalizeGrantDurationOption(body.durationMs);
    if (durationMs === null) return jsonRes(res, 400, { ok: false, error: 'invalid_duration' });
    if (durationMs !== undefined) grantExtras.durationMs = durationMs;
  }
  const result = hasSubjectLarkAppIds
    ? await exactChatGrantHandler({
        operation: body.operation,
        receiverLarkAppId: cachedLarkAppId,
        chatId: body.chatId,
        subjectLarkAppIds: body.subjectLarkAppIds,
        ...grantExtras,
      })
    : await exactChatGrantHandler({
        operation: body.operation,
        receiverLarkAppId: cachedLarkAppId,
        chatId: body.chatId,
        subjectOpenIds: body.subjectOpenIds,
        ...grantExtras,
      });
  if (!result.ok) {
    const { status, ...responseBody } = result;
    return jsonRes(res, status, responseBody);
  }
  return jsonRes(res, 200, result);
});

// ─── Single-topic mentionless leases ───────────────────────────────────────

/**
 * Grant, revoke, or list time-bounded single-topic (`(app_id, chat_id, root_id)`)
 * mentionless leases. Protected by the same loopback + `X-Botmux-Cli-Auth` HMAC
 * boundary and `receiverLarkAppId` anti-misrouting guard as `/api/grants/chat`.
 * Never modifies `allowedChatGroups` or chat-wide `chatMentionModes`.
 */
ipcRoute('POST', '/api/topic-leases', async (req, res) => {
  const localPort = req.socket.localPort;
  const authBind = localPort ? cliAuthBind('POST', '/api/topic-leases', localPort) : undefined;
  if (!authBind || !tokenRouteAuthorized(req, authBind)) {
    return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
  }
  if (!cachedLarkAppId) {
    return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  }
  const body = await readJsonBodyOrBadJson<{
    operation?: unknown;
    receiverLarkAppId?: unknown;
    chatId?: unknown;
    rootId?: unknown;
    durationMs?: unknown;
    createdBy?: unknown;
  }>(req, res);
  if (body === BAD_JSON) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonRes(res, 400, {
      ok: false,
      error: 'invalid_body',
      message: 'Request body must be a JSON object',
    });
  }
  if (body.receiverLarkAppId !== cachedLarkAppId) {
    return jsonRes(res, 409, {
      ok: false,
      error: 'receiver_mismatch',
      receiverLarkAppId: cachedLarkAppId,
    });
  }
  const result = await topicLeaseHandler({
    operation: body.operation,
    receiverLarkAppId: cachedLarkAppId,
    ...(Object.prototype.hasOwnProperty.call(body, 'chatId') ? { chatId: body.chatId } : {}),
    ...(Object.prototype.hasOwnProperty.call(body, 'rootId') ? { rootId: body.rootId } : {}),
    ...(Object.prototype.hasOwnProperty.call(body, 'durationMs') ? { durationMs: body.durationMs } : {}),
    ...(Object.prototype.hasOwnProperty.call(body, 'createdBy') ? { createdBy: body.createdBy } : {}),
  });
  if (!result.ok) {
    const { status, ...responseBody } = result;
    return jsonRes(res, status, responseBody);
  }
  return jsonRes(res, 200, result);
});

// ─── blockedUsers (talk/operate deny list, P1c) ───────────────────────────

// Read the raw config entries plus the resolved receiver-scoped open_ids.
// Bare loopback route: the global trusted-host HMAC gate protects it.
ipcRoute('GET', '/api/blocked-users', requireBoundBot(async (_req, res) => {
  let bot;
  try { bot = getBot(cachedLarkAppId); } catch {
    return jsonRes(res, 404, { ok: false, error: 'bot_not_registered' });
  }
  return jsonRes(res, 200, {
    ok: true,
    raw: bot.config.blockedUsers ?? [],
    resolved: bot.resolvedBlockedUsers ?? [],
  });
}, NOT_BOUND_BODY.okFalse));

// Replace the whole blocklist. Empty array clears it. Owner/admin guards live
// in setBotBlockedUsers (cannot_block_admin carries the conflicting ou_ list).
// {removeOpenIds} instead unblocks those open_ids by identity, also lifting raw
// entries written as email/on_/mobile — the row-unblock button uses this route.
ipcRoute('PUT', '/api/blocked-users', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ entries?: unknown; removeOpenIds?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (body.entries !== undefined && body.removeOpenIds !== undefined) {
    return jsonRes(res, 400, { ok: false, error: 'entries_and_removeOpenIds_conflict' });
  }
  const isStringArray = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every(item => typeof item === 'string');
  let result: SetBlockedUsersResult;
  if (body.removeOpenIds !== undefined) {
    if (!isStringArray(body.removeOpenIds)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_remove_open_ids' });
    }
    result = await removeBlockedUsers(cachedLarkAppId, body.removeOpenIds);
  } else {
    if (!isStringArray(body.entries)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_entries' });
    }
    result = await setBotBlockedUsers(cachedLarkAppId, body.entries);
  }
  if (result.ok) return jsonRes(res, 200, result);
  if (result.reason === 'cannot_block_admin') {
    return jsonRes(res, 409, {
      ok: false,
      error: 'cannot_block_admin',
      conflicting: result.conflicting ?? [],
    });
  }
  if (result.reason === 'empty_resolved') {
    return jsonRes(res, 422, { ok: false, error: 'empty_resolved' });
  }
  if (result.reason === 'bot_not_registered') {
    return jsonRes(res, 404, { ok: false, error: 'bot_not_registered' });
  }
  return jsonRes(res, 400, { ok: false, error: result.reason });
}, NOT_BOUND_BODY.okFalse));

// Whole-chat talk grant toggle: allowedChatGroups makes EVERY current member
// pass canTalk in that chat (talk-only; canOperate is untouched).
ipcRoute('PUT', '/api/chat-group-grant', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ chatId?: unknown; granted?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (typeof body.chatId !== 'string' || !isValidRoleChatId(body.chatId)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  }
  if (typeof body.granted !== 'boolean') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_granted' });
  }
  const result = body.granted
    ? await addAllowedChatGroup(cachedLarkAppId, body.chatId)
    : await removeAllowedChatGroup(cachedLarkAppId, body.chatId);
  if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.reason });
  if ('created' in result) return jsonRes(res, 200, { ok: true, created: result.created });
  return jsonRes(res, 200, { ok: true, removed: result.removed });
}, NOT_BOUND_BODY.okFalse));

// ─── Groups (Phase B) ──────────────────────────────────────────────────────

// 只读：单群拓扑（群管理对话框打开时查一次）。列表接口 /im/v1/chats 不返回
// group_message_type，「普通群切成话题布局」只能靠单群详情识别；复用
// getChatModeStrict（自带缓存），失败时回 'unknown' 让前端保守处理。
ipcRoute('GET', '/api/group-chat-mode/:chatId', async (_req, res, p) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const chatMode = await getChatModeStrict(cachedLarkAppId, p.chatId);
  return jsonRes(res, 200, { ok: true, chatId: p.chatId, chatMode });
});

// 群管理页按 (群 × bot) 设置普通群回复模式。mode='inherit' 清除群级覆盖、恢复
// 跟随 Bot 默认——收缩性删除，不做拓扑闸（群被切成话题布局后也要能清掉休眠覆盖）；
// 其它值写入新覆盖，必须严格确认是普通群（查不到拓扑时 fail-closed）。
// VC 会议仍走上面兼容的 POST /api/chat-reply-mode（本地写、不查拓扑）。
ipcRoute('PUT', '/api/group-reply-mode/:chatId', async (req, res, p) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  const rawMode = typeof (body as any)?.mode === 'string' ? (body as any).mode : '';
  if (isChatReplyModeInheritArg(rawMode)) {
    const result = await clearChatReplyMode(cachedLarkAppId, p.chatId);
    if (!result.ok) return jsonRes(res, 500, { ok: false, error: result.reason });
    return jsonRes(res, 200, { ...result, chatId: p.chatId });
  }
  const mode = normalizeChatReplyMode(rawMode);
  if (!mode) return jsonRes(res, 400, { ok: false, error: 'invalid_mode' });
  const chatMode = await getChatModeStrict(cachedLarkAppId, p.chatId);
  if (chatMode === 'unknown') return jsonRes(res, 503, { ok: false, error: 'chat_mode_unconfirmed' });
  if (chatMode !== 'group') return jsonRes(res, 409, { ok: false, error: 'regular_group_required' });
  if (isSessionGroup(p.chatId)) return jsonRes(res, 409, { ok: false, error: 'session_group_not_configurable' });
  const result = await setChatReplyMode(cachedLarkAppId, p.chatId, mode);
  if (!result.ok) return jsonRes(res, 500, { ok: false, error: result.reason });
  return jsonRes(res, 200, { ...result, chatId: p.chatId });
});

// Per-chat @ policy companion to /api/group-reply-mode. Host clients and local
// E2E teardown can restore a baseline without another fragile round of browser
// commands. Same HMAC, topology and hot-write path as /mention-mode.
ipcRoute('PUT', '/api/group-mention-mode/:chatId', async (req, res, p) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  const mode = normalizeGroupMentionMode(typeof (body as any)?.mode === 'string' ? (body as any).mode : undefined);
  if (!mode) return jsonRes(res, 400, { ok: false, error: 'invalid_mode' });
  const chatMode = await getChatModeStrict(cachedLarkAppId, p.chatId);
  if (chatMode === 'unknown') return jsonRes(res, 503, { ok: false, error: 'chat_mode_unconfirmed' });
  if (chatMode !== 'group') return jsonRes(res, 409, { ok: false, error: 'regular_group_required' });
  if (isSessionGroup(p.chatId)) return jsonRes(res, 409, { ok: false, error: 'session_group_not_configurable' });
  const result = await setChatMentionMode(cachedLarkAppId, p.chatId, mode);
  if (!result.ok) return jsonRes(res, 500, { ok: false, error: result.reason });
  return jsonRes(res, 200, { ...result, chatId: p.chatId });
});

ipcRoute('PUT', '/api/group-idle-close/:chatId', requireBoundBot(async (req, res, p) => {
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  let settings: GroupIdleCloseSettings;
  try { settings = parseGroupIdleClose(await readJsonBody(req)); }
  catch (e) { return jsonRes(res, 400, { ok: false, error: e instanceof Error ? e.message : 'bad_json' }); }
  const result = await setGroupIdleClose(cachedLarkAppId, p.chatId, settings);
  return jsonRes(res, result.ok ? 200 : 500, result);
}, NOT_BOUND_BODY.okFalse));

ipcRoute('PUT', '/api/group-serial-input/:chatId', requireBoundBot(async (req, res, p) => {
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  let enabled: boolean;
  try { enabled = parseGroupSerialInput(await readJsonBody(req)); }
  catch (e) { return jsonRes(res, 400, { ok: false, error: e instanceof Error ? e.message : 'bad_json' }); }
  const result = await setGroupSerialInput(cachedLarkAppId, p.chatId, enabled);
  return jsonRes(res, result.ok ? 200 : 500, result);
}, NOT_BOUND_BODY.okFalse));

// Per-group run-process (streaming) card switch. Same storage as the in-chat
// `/card off` / `/card on` (`noCardChats` via setCardMode), but silent: no
// confirmation is posted into the chat. `enabled:true` clears the chat
// override (inherit the bot-level setting), `enabled:false` == `/card off`.
ipcRoute('PUT', '/api/group-card-mode/:chatId', async (req, res, p) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  const appId = cachedLarkAppId;
  const chatId = p.chatId;
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  let body: unknown;
  try { body = await readJsonBody(req); }
  catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => key !== 'enabled')
    || typeof (body as { enabled?: unknown }).enabled !== 'boolean') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_enabled' });
  }
  const enabled = (body as { enabled: boolean }).enabled;
  const result = await setCardMode(appId, chatId, !enabled);
  if (!result.ok) {
    return jsonRes(res, result.reason === 'bot_not_registered' ? 404 : 500, { ok: false, error: result.reason });
  }
  // Like `/card off|on`: a prior `/card` summon must not keep short-circuiting
  // the new chat setting. Clear it across every topic of this bot in this chat,
  // only after both the persisted and the in-memory config have moved.
  for (const session of getActiveSessionsRegistry()?.values() ?? []) {
    if (session.larkAppId === appId && session.chatId === chatId) session.streamingCardForced = undefined;
  }
  return jsonRes(res, 200, { ok: true, enabled, changed: result.changed });
});

/** Trusted plugin host operation; actor identity remains bound to the command sender. */
ipcRoute('PUT', '/api/groups/:chatId/feed-group', requireBoundBot(async (req, res, p) => {
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  const { actorOpenId, label } = body as Record<string, unknown>;
  if (typeof actorOpenId !== 'string' || (label !== null && typeof label !== 'string')) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  const cancelled = new AbortController();
  const onClose = () => { if (!res.writableEnded) cancelled.abort(); };
  res.once('close', onClose);
  try {
    const result = await setChatFeedGroup(cachedLarkAppId, p.chatId, actorOpenId, label, cancelled.signal);
    return jsonRes(res, result.ok ? 200 : result.error === 'permission_denied' ? 403 : 400, result);
  } finally { res.off('close', onClose); }
}, NOT_BOUND_BODY.okFalse));

/** Generic plugin operation: managedLabels must be explicit — an array limits removal, null clears all normal groups; omitted is rejected. */
ipcRoute('PUT', '/api/groups/:chatId/feed-groups', requireBoundBot(async (req, res, p) => {
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
  const { actorOpenId, label, managedLabels } = body as Record<string, unknown>;
  if (typeof actorOpenId !== 'string' || !isFeedGroupSelection(label, managedLabels)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_chat_label' });
  }
  const cancelled = new AbortController();
  const onClose = () => { if (!res.writableEnded) cancelled.abort(); };
  res.once('close', onClose);
  try {
    const result = await setChatFeedGroup(cachedLarkAppId, p.chatId, actorOpenId, label as string | null, cancelled.signal, managedLabels);
    return jsonRes(res, result.ok ? 200 : result.error === 'permission_denied' ? 403 : 400, result);
  } finally { res.off('close', onClose); }
}, NOT_BOUND_BODY.okFalse));

ipcRoute('PUT', '/api/group-default-models/:chatId', requireBoundBot(async (req, res, p) => {
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  let models;
  try { models = parseGroupDefaultModels(await readJsonBody(req)); }
  catch (e) { return jsonRes(res, 400, { ok: false, error: e instanceof Error ? e.message : 'bad_json' }); }
  const result = await setGroupDefaultModels(cachedLarkAppId, p.chatId, models);
  const badRequest = !result.ok && (
    result.reason === 'unsupported_reasoning_effort'
    || result.reason === 'unsupported_service_tier'
    || result.reason === 'model_not_in_custom_picker'
    || result.reason === 'config_selection_changed'
    || result.reason?.startsWith('service_tier_') === true
  );
  return jsonRes(res, result.ok ? 200 : badRequest ? 400 : 500, result);
}, NOT_BOUND_BODY.okFalse));

ipcRoute('GET', '/api/groups', requireBoundBot(async (_req, res) => {
  try {
    const chats = await groupsStore.listChats(cachedLarkAppId);
    let agentDefaults: { agentCliId?: string; agentModel?: string; agentReasoningEffort?: string; agentServiceTier?: string } = {};
    let groupDefaultModels: Record<string, import('./group-default-models.js').GroupDefaultModels> = {};
    let groupSerialInput: Record<string, boolean> = {};
    let groupIdleClose: Record<string, GroupIdleCloseSettings> = {};
    let pinStreamingCardMasterEnabled = false;
    let noPinStreamingCardChats = new Set<string>();
    let streamingCardMasterEnabled = true;
    let noCardChats = new Set<string>();
    let effectiveMessageListenerForChat: ((chatId: string) => boolean) | undefined;
    try {
      const botState = getBot(cachedLarkAppId);
      const botConfig = botState.config;
      agentDefaults = { agentCliId: botConfig.cliId, agentModel: botConfig.model, agentReasoningEffort: botConfig.reasoningEffort, agentServiceTier: botConfig.serviceTier };
      groupDefaultModels = botConfig.groupDefaultModels ?? {};
      groupSerialInput = botConfig.groupSerialInput ?? {};
      groupIdleClose = botConfig.groupIdleClose ?? {};
      pinStreamingCardMasterEnabled = botConfig.pinStreamingCard === true;
      noPinStreamingCardChats = new Set(botConfig.noPinStreamingCardChats ?? []);
      streamingCardMasterEnabled = botConfig.disableStreamingCard !== true;
      noCardChats = new Set(botConfig.noCardChats ?? []);
      effectiveMessageListenerForChat = (chatId) => resolveEffectiveMessageListener(botState, chatId)?.enabled === true;
    } catch {
      // Fail open for the groups board when config lookup is unavailable:
      // rows still render with safe defaults instead of dropping the whole list.
    }
    // Stamp a firstSeenAt timestamp for every chat (preserve existing values,
    // backfill new ones with Date.now()). Lark doesn't expose chat create_time
    // anywhere, so the dashboard sorts by this client-side proxy instead.
    const seenMap = chatFirstSeenStore.markSeenBulk(chats.map(c => c.chatId));
    // 请求级熔断的会话群摘要解析器（见 makeSessionGroupBoardFields）。
    const sessionGroupFields = makeSessionGroupBoardFields();
    // Annotate each chat with its oncall binding (if any) so the dashboard
    // matrix can show toggle state without a second round-trip.
    const enriched = chats.map(c => {
      const oncall = oncallStore.getOncallStatus(cachedLarkAppId, c.chatId);
      const hasRole = resolveRoleFile(cachedLarkAppId, c.chatId) !== null;
      const hasMessageListener = effectiveMessageListenerForChat?.(c.chatId) ?? false;
      // /introduce 记录的外部 botmux 机器人（按名字）——dashboard 团队看板用
      // 它识别「介绍过同团队机器人的协作群」。
      const observedBotNames = observedBotsStore
        .listObservedBots(config.session.dataDir, cachedLarkAppId, c.chatId)
        .map(b => b.name);
      const pinStreamingCardChatEnabled = !noPinStreamingCardChats.has(c.chatId);
      const streamingCardChatEnabled = !noCardChats.has(c.chatId);
      return {
        ...c,
        oncallChat: oncall ?? null,
        ...agentDefaults,
        serialInput: groupSerialInput[c.chatId] === true,
        idleClose: groupIdleClose[c.chatId] ?? DEFAULT_GROUP_IDLE_CLOSE,
        replyMode: getChatReplyModeState(cachedLarkAppId, c.chatId),
        mentionMode: resolveGroupMentionMode(cachedLarkAppId, c.chatId),
        ...(groupDefaultModels[c.chatId] ? { defaultModels: groupDefaultModels[c.chatId] } : {}),
        firstSeenAt: seenMap.get(c.chatId) ?? null,
        hasRole,
        hasMessageListener,
        hasMessageListenerConfig: getMessageListenerConfig(cachedLarkAppId, c.chatId) !== null || hasMessageListener,
        observedBotNames,
        pinStreamingCardMasterEnabled,
        pinStreamingCardChatEnabled,
        pinStreamingCardEffectiveEnabled: pinStreamingCardMasterEnabled && pinStreamingCardChatEnabled,
        // Run-process card: chat-level `/card off` (noCardChats) over the bot
        // master (disableStreamingCard, which final-only reply mode also sets).
        streamingCardMasterEnabled,
        streamingCardChatEnabled,
        streamingCardEffectiveEnabled: streamingCardMasterEnabled && streamingCardChatEnabled,
        // 会话群分型（p2pMode=group 自动创建）：dashboard 群组页据此把它们放进
        // 独立的「会话群」视图，避免淹没需要人工管理的常驻群；附带的摘要用于
        // 按最近活跃排序、显示会话状态和跳转当前会话。
        ...sessionGroupFields(c.chatId),
      };
    });
    jsonRes(res, 200, { chats: enriched });
  } catch (e) {
    jsonRes(res, 502, { error: String(e) });
  }
}));

// Host-only routes: deliberately absent from public and session-capability allowlists.
ipcRoute('GET', '/api/groups/:chatId/messages', requireBoundBot(async (req, res, p) => {
  const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
  try {
    const result = await createGroupMessageRecallService(cachedLarkAppId).list(p.chatId, {
      pageToken: query.get('pageToken') ?? undefined,
      threadRootId: query.get('threadRootId') ?? undefined,
    });
    return jsonRes(res, 200, result);
  } catch (error) {
    return jsonRes(res, error instanceof GroupRecallError ? error.status : 502,
      { ok: false, error: error instanceof Error ? error.message : 'message_list_failed' });
  }
}, NOT_BOUND_BODY.okFalse));

ipcRoute('POST', '/api/groups/:chatId/messages/recall', requireBoundBot(async (req, res, p) => {
  const body = await readJsonBodyOrBadJson<unknown>(req, res);
  if (body === BAD_JSON) return;
  try {
    const result = await createGroupMessageRecallService(cachedLarkAppId).recall(p.chatId, body);
    return jsonRes(res, 200, result);
  } catch (error) {
    return jsonRes(res, error instanceof GroupRecallError ? error.status : 502,
      { ok: false, error: error instanceof Error ? error.message : 'message_recall_failed' });
  }
}, NOT_BOUND_BODY.okFalse));

ipcRoute('GET', '/api/groups/:chatId/membership', requireBoundBot(async (_req, res, p) => {
  try {
    const inChat = await groupsStore.isInChat(cachedLarkAppId, p.chatId);
    jsonRes(res, 200, { inChat });
  } catch (e) {
    jsonRes(res, 502, { error: String(e) });
  }
}));

function postBoundGroupMessage(larkAppId: string, input: GroupSendInput, beforeAttempt?: () => Promise<void>) {
  return sendRequestBoundGroupMessage({
    larkAppId, storePath: groupSendStorePath(larkAppId), beforeAttempt,
    send: (chatId, text, uuid, beforeWrite) => sendMessage(larkAppId, chatId, text, input.msgType ?? 'text', uuid, undefined, { suppressHook: true, beforeWrite }),
    onCommitted: (payload) => emitHookEventLocal('outbound.send', { ...payload }),
  }, input);
}

class HostPostDestinationError extends Error {
  constructor(readonly status: number, message: string, readonly providerCode?: number) { super(message); }
}

async function checkHostPostDestination(larkAppId: string, chatId: string, rootMessageId?: string) {
  try {
    if (!await isCurrentBotInChat(larkAppId, chatId)) throw new HostPostDestinationError(403, 'bot_not_in_chat');
    if (rootMessageId) {
      const owner = await lookupMessageChatId(larkAppId, rootMessageId, { timeoutMs: 10_000 });
      if (!owner) throw new HostPostDestinationError(404, 'topic_not_visible');
      if (owner !== chatId) throw new HostPostDestinationError(409, 'topic_chat_mismatch');
    }
  } catch (error) {
    if (error instanceof HostPostDestinationError) throw error;
    throw new HostPostDestinationError(502, 'destination_lookup_failed', extractLarkBusinessCode(error));
  }
}

ipcRoute('POST', HOST_POST_PATH, requireBoundBot(async (req, res) => {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const body = await readJsonBodyOrBadJson(req, res, HOST_POST_MAX_BODY_BYTES);
  if (body === BAD_JSON) return;
  const parsed = hostPostRequest.safeParse(body);
  if (!parsed.success) return jsonRes(res, 400, { ok: false, error: 'invalid_request' });
  const { larkAppId, text, msgType, requestId, urgent, urgentUserOpenIds, recallAfterSec, ...target } = parsed.data;
  const { chatId, rootMessageId, userOpenId } = target;
  // Discovery can race an IPC port being reused. The bound Bot must match.
  if (larkAppId !== cachedLarkAppId) return jsonRes(res, 409, { ok: false, error: 'bot_mismatch' });
  if (getBot(larkAppId).config.apiOnly) return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled' });
  const payload = hostPostContent(text, msgType);
  if (!payload.ok) return jsonRes(res, 400, { ok: false, error: 'invalid_request' });
  const { content } = payload;
  const beforeAttempt = chatId ? () => checkHostPostDestination(larkAppId, chatId, rootMessageId) : undefined;
  try {
    const result = chatId && !rootMessageId
      ? await postBoundGroupMessage(larkAppId, { chatId, requestId, content, msgType }, beforeAttempt)
      : await sendRequestBoundMessage({
        larkAppId,
        beforeAttempt,
        // Keep legacy group records readable by older daemons after a downgrade.
        storePath: join(config.session.dataDir, `host-posts-${larkAppId}.json`),
        send: (uuid, beforeWrite, onAttemptStart) => userOpenId !== undefined
          ? sendUserMessage(larkAppId, userOpenId, content, msgType ?? 'text', uuid, undefined, { beforeWrite })
          : replyMessage(larkAppId, rootMessageId!, content, msgType ?? 'text', true, uuid, { chatId }, { suppressHook: true, beforeWrite, onAttemptStart }),
        onCommitted: (replyId, uuid) => {
          if (rootMessageId) emitHookEventLocal('outbound.reply', {
            larkAppId, chatId, messageId: rootMessageId, replyId, uuid, requestId,
            content, msgType: msgType ?? 'text', replyInThread: true,
          });
        },
      }, target, requestId, content, msgType);
    if (!result.ok) {
      const error = result.error === 'send_failed' && result.retryable ? 'outcome_unknown' : result.error;
      return jsonRes(res, result.status, { ok: false, error, retryable: result.retryable ?? false, requestId,
        ...('providerCode' in result ? { providerCode: result.providerCode } : {}), });
    }
    let urgentReceipt: { mode: 'app' | 'sms' | 'phone'; sent: boolean; skippedReplay?: boolean; error?: string } | undefined;
    if (urgent) {
      if (result.replayed) {
        urgentReceipt = { mode: urgent, sent: false, skippedReplay: true };
      } else {
        const recipients = urgentUserOpenIds ?? (userOpenId ? [userOpenId] : []);
        try {
          await urgentMessage(larkAppId, result.messageId, recipients, urgent);
          urgentReceipt = { mode: urgent, sent: true };
        } catch (urgentErr) {
          const detail = urgentErr instanceof Error ? urgentErr.message : String(urgentErr);
          logger.warn(`[host-post] urgent(${urgent}) failed for ${result.messageId}: ${detail}`);
          urgentReceipt = { mode: urgent, sent: false, error: detail };
        }
      }
    }
    let recallScheduledSec: number | undefined;
    if (recallAfterSec !== undefined && !result.replayed) {
      recallScheduledSec = recallAfterSec;
      const timer = setTimeout(() => {
        void deleteMessage(larkAppId, result.messageId, { acceptWithdrawn: true }).catch((recallErr) => {
          logger.warn(`[host-post] scheduled recall failed for ${result.messageId}: ${recallErr instanceof Error ? recallErr.message : String(recallErr)}`);
        });
      }, recallAfterSec * 1000);
      timer.unref?.();
    }
    return jsonRes(res, 200, {
      ok: true,
      larkAppId,
      ...target,
      messageId: result.messageId,
      requestId,
      replayed: result.replayed,
      ...(urgentReceipt ? { urgent: urgentReceipt } : {}),
      ...(recallScheduledSec !== undefined ? { recallScheduledSec } : {}),
    });
  } catch (error) {
    if (error instanceof HostPostDestinationError) {
      return jsonRes(res, error.status, { ok: false, error: error.message, retryable: error.status === 502, providerCode: error.providerCode, requestId });
    }
    logger.warn(`[host-post] store unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return jsonRes(res, 503, { ok: false, error: 'outcome_unknown', requestId, retryable: true });
  }
}, NOT_BOUND_BODY.okFalse));

/**
 * Request-bound send (see services/request-bound-group-send.ts): body exactly
 * `{requestId, content}` (plain text). Returns `{ok, messageId, replayed}`.
 * The same requestId never produces a second visible message; an attempt whose
 * outcome cannot be reconciled any more is `409 outcome_unknown`.
 *
 * `sendMessage` always suppresses its own outbound hook. The hook fires from
 * `onCommitted` after the sent record is durable, at most once per message id.
 * `larkAppId` and `chatId` are on that payload because hook filters gate on them.
 */
ipcRoute('POST', '/api/groups/:chatId/messages', requireBoundBot(async (req, res, p) => {
  const body = await readJsonBodyOrBadJson<unknown>(req, res, GROUP_SEND_BODY_MAX_BYTES);
  if (body === BAD_JSON) return;
  const input = parseGroupSendBody(body);
  if (!input) return jsonRes(res, 400, { ok: false, error: 'invalid_request' });
  const larkAppId = cachedLarkAppId;
  try {
    const result = await postBoundGroupMessage(larkAppId, { chatId: p.chatId, ...input });
    const { status, ...rest } = result;
    return jsonRes(res, status, rest);
  } catch (e) {
    // Fail closed. The provider may already have accepted (the post-send save
    // failed). Retry this same requestId; a new one can post a second message.
    logger.warn(`[group-send] store unavailable: ${e instanceof Error ? e.message : String(e)}`);
    return jsonRes(res, 503, { ok: false, error: 'store_unavailable', retryable: true });
  }
}, NOT_BOUND_BODY.okFalse));

/** Read-back of one message in this chat: sender, deleted flag, text and the bound requestId (if any). */
ipcRoute('GET', '/api/groups/:chatId/messages/:messageId', requireBoundBot(async (_req, res, p) => {
  const larkAppId = cachedLarkAppId;
  const result = await readRequestBoundGroupMessage({
    larkAppId, storePath: groupSendStorePath(larkAppId),
    detail: id => getMessageDetail(larkAppId, id, { userCardContent: false, timeoutMs: 10000 }),
  }, p.chatId, p.messageId);
  if (!result.ok) return jsonRes(res, result.status, { ok: false, error: result.error });
  return jsonRes(res, 200, result);
}, NOT_BOUND_BODY.okFalse));

/** Host-only rename through this daemon's exact bot identity. */
ipcRoute('PUT', '/api/groups/:chatId/name', requireBoundBot(async (req, res, p) => {
  const body = await readJsonBodyOrBadJson<Record<string, unknown>>(req, res);
  if (body === BAD_JSON) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => key !== 'name')) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_request' });
  }
  const normalized = normalizeLarkChatName(body.name);
  if (!normalized.ok) return jsonRes(res, 400, normalized);

  const larkAppId = cachedLarkAppId;
  await chatRenameSerialQueue.run(`${larkAppId}:${p.chatId}`, async () => {
    const response = await executeChatRename({
      larkAppId,
      chatId: p.chatId,
      name: normalized.name,
      trigger: 'host_api',
      botOpenId: getBotOpenId(larkAppId),
    }, {
      renameChat: groupsStore.renameChat,
      activeSessions: () => getActiveSessionsRegistry()?.values() ?? [],
      persistSession: sessionStore.updateSession,
      logger,
    });
    return jsonRes(res, response.status, response.body);
  });
}, NOT_BOUND_BODY.okFalse));

ipcRoute('POST', '/api/groups/:chatId/add-bots', requireBoundBot(async (req, res, p) => {
  let body: { larkAppIds?: unknown };
  try {
    body = await readJsonBody<{ larkAppIds?: string[] }>(req);
  } catch {
    return jsonRes(res, 400, { error: 'bad_json' });
  }
  if (!Array.isArray(body.larkAppIds) || !body.larkAppIds.every(x => typeof x === 'string')) {
    return jsonRes(res, 400, { error: 'larkAppIds_required' });
  }
  try {
    const result = await groupsStore.addBotToChat(cachedLarkAppId, p.chatId, body.larkAppIds as string[]);
    jsonRes(res, 200, { result });
  } catch (e) {
    jsonRes(res, 502, { error: String(e) });
  }
}));

// Disband (delete) a chat from this bot's identity. Public route picks an
// in-chat bot as the executor; this just performs the call.
ipcRoute('POST', '/api/groups/:chatId/disband', requireBoundBot(async (_req, res, p) => {
  const r = await groupsStore.disbandChat(cachedLarkAppId, p.chatId);
  jsonRes(res, 200, r);
}));

/** Trusted-host completion of the same close-before-disband flow as /dismiss.
 *  This is deliberately outside the in-session capability route set: loopback
 *  connectivity or a session capability never authorizes group teardown. */
ipcRoute('POST', '/api/groups/:chatId/dismiss', requireBoundBot(async (req, res, p) => {
  const emptyCleanup = { worktreesRemoved: [], worktreesSkipped: [] };
  if (!isTrustedHostIpcRequest(req)) {
    return jsonRes(res, 403, {
      ok: false, status: 'no_permission', closedSessionCount: 0, disbanded: false,
      disbandedByAppId: null, workingDirs: [], ...emptyCleanup, error: 'trusted_host_required',
    });
  }
  if (coordinationModeIsPrimary()) {
    return jsonRes(res, 409, {
      ok: false, status: 'unavailable', closedSessionCount: 0, disbanded: false,
      disbandedByAppId: null, workingDirs: [], ...emptyCleanup, error: 'durable_primary_unsupported',
    });
  }
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(p.chatId)) {
    return jsonRes(res, 400, {
      ok: false, status: 'unsupported', closedSessionCount: 0, disbanded: false,
      disbandedByAppId: null, workingDirs: [], ...emptyCleanup, error: 'invalid_chat_id',
    });
  }
  const body = await readJsonBodyOrBadJson<unknown>(req, res);
  if (body === BAD_JSON) return;
  const input = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
  const allowed = new Set(['disbandChat', 'cleanupWorktrees', 'cardVisibility']);
  if (!input || Object.keys(input).some(key => !allowed.has(key))
    || (input.disbandChat !== undefined && typeof input.disbandChat !== 'boolean')
    || (input.cleanupWorktrees !== undefined && input.cleanupWorktrees !== 'none' && input.cleanupWorktrees !== 'clean-only')
    || (input.cardVisibility !== undefined && input.cardVisibility !== 'private')) {
    return jsonRes(res, 400, {
      ok: false, status: 'unsupported', closedSessionCount: 0, disbanded: false,
      disbandedByAppId: null, workingDirs: [], ...emptyCleanup, error: 'invalid_request',
    });
  }

  let result: DismissResult;
  try {
    result = await dismissSessionGroup({
      larkAppId: cachedLarkAppId,
      chatId: p.chatId,
      rootId: p.chatId,
      senderId: '',
      trustedHost: true,
      disbandChat: input.disbandChat ?? true,
      cardVisibility: input.cardVisibility,
      activeSessions: getActiveSessionsRegistry() ?? new Map(),
    });
  } catch (error) {
    logger.warn(`[group-dismiss] unexpected failure: ${error}`);
    return jsonRes(res, 503, {
      ok: false, status: 'unavailable', closedSessionCount: 0, disbanded: false,
      disbandedByAppId: null, workingDirs: [], ...emptyCleanup, error: 'dismiss_unavailable',
    });
  }
  const closure = 'workingDirs' in result ? result : undefined;
  const cleanup = input.cleanupWorktrees === 'clean-only' && closure
    ? await cleanupDismissWorktrees(closure.cleanupWorkingDirs ?? [])
    : emptyCleanup;
  const ok = result.status === 'dismissed' || result.status === 'closed';
  const httpStatus = ok ? 200
    : result.status === 'disband_failed' ? 502
      : result.status === 'no_permission' || result.status === 'owner_only' ? 403
        : result.status === 'unavailable' ? 503 : 409;
  return jsonRes(res, httpStatus, {
    ok,
    status: result.status,
    closedSessionCount: closure?.closedSessionCount ?? 0,
    disbanded: result.status === 'dismissed',
    disbandedByAppId: result.status === 'dismissed' ? result.disbandedByAppId ?? null : null,
    workingDirs: closure?.workingDirs ?? [],
    ...cleanup,
    error: ok ? null : result.status === 'disband_failed' ? result.error ?? result.status : result.status,
  });
}, NOT_BOUND_BODY.okFalse));

// Make this bot leave the chat. Always works on a member bot per Lark docs.
ipcRoute('POST', '/api/groups/:chatId/leave', requireBoundBot(async (_req, res, p) => {
  const r = await groupsStore.leaveChat(cachedLarkAppId, p.chatId);
  jsonRes(res, 200, r);
}));

function isLarkTransportDisabledError(err: unknown): boolean {
  return err instanceof LarkTransportDisabledError
    || (err instanceof Error && err.name === 'LarkTransportDisabledError');
}

function isBoundBotApiOnly(larkAppId: string): boolean {
  try {
    return getBot(larkAppId).config.apiOnly === true;
  } catch {
    return false;
  }
}

/**
 * Host-only top-notice setter through this daemon's exact bound bot identity.
 * Enforces bound-bot mismatch (port-reuse guard), apiOnly transport refusal,
 * live chat membership, and message-to-chat ownership (inside putChatTopNotice).
 */
ipcRoute('POST', '/api/groups/:chatId/top-notice', requireBoundBot(async (req, res, p) => {
  const body = await readJsonBodyOrBadJson<unknown>(req, res, 16 * 1024);
  if (body === BAD_JSON) return;
  const larkAppId = cachedLarkAppId;
  const parsed = parseGroupTopNoticeRequest(p.chatId, body, larkAppId);
  if (!parsed.ok) return jsonRes(res, parsed.status, { ok: false, error: parsed.error });
  if (isBoundBotApiOnly(larkAppId)) {
    return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled' });
  }
  try {
    const inChat = await larkClient.isCurrentBotInChat(larkAppId, parsed.chatId);
    if (!inChat) return jsonRes(res, 403, { ok: false, error: 'bot_not_in_chat' });
  } catch (err) {
    if (isLarkTransportDisabledError(err)) {
      return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled' });
    }
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(err) });
  }
  try {
    await chatTopNotice.putChatTopNotice(larkAppId, parsed.chatId, parsed.messageId);
    return jsonRes(res, 200, {
      ok: true,
      larkAppId,
      chatId: parsed.chatId,
      messageId: parsed.messageId,
    });
  } catch (err) {
    if (isLarkTransportDisabledError(err)) {
      return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled' });
    }
    const msg = ipcErrorText(err);
    if (msg.startsWith('message_chat_unavailable')) {
      return jsonRes(res, 404, { ok: false, error: 'message_chat_unavailable' });
    }
    if (msg.startsWith('message_chat_mismatch')) {
      return jsonRes(res, 409, { ok: false, error: 'message_chat_mismatch' });
    }
    return jsonRes(res, 502, { ok: false, error: msg });
  }
}, NOT_BOUND_BODY.okFalse));

/**
 * Host-only share-link generator through this daemon's exact bound bot identity.
 * Enforces bound-bot mismatch, apiOnly transport refusal, and live chat membership
 * before invoking `getChatShareLink`.
 */
ipcRoute('POST', '/api/groups/:chatId/share-link', requireBoundBot(async (req, res, p) => {
  const body = await readJsonBodyOrBadJson<unknown>(req, res, 16 * 1024);
  if (body === BAD_JSON) return;
  const larkAppId = cachedLarkAppId;
  const parsed = parseGroupShareLinkRequest(p.chatId, body, larkAppId);
  if (!parsed.ok) return jsonRes(res, parsed.status, { ok: false, error: parsed.error });
  if (isBoundBotApiOnly(larkAppId)) {
    return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled' });
  }
  try {
    const inChat = await larkClient.isCurrentBotInChat(larkAppId, parsed.chatId);
    if (!inChat) return jsonRes(res, 403, { ok: false, error: 'bot_not_in_chat' });
  } catch (err) {
    if (isLarkTransportDisabledError(err)) {
      return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled' });
    }
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(err) });
  }
  try {
    const result = await groupsStore.getChatShareLink(larkAppId, parsed.chatId, parsed.validityPeriod);
    if (!result.ok) {
      return jsonRes(res, 502, { ok: false, error: result.error });
    }
    return jsonRes(res, 200, {
      ok: true,
      larkAppId,
      chatId: parsed.chatId,
      validityPeriod: parsed.validityPeriod,
      shareLink: result.shareLink,
    });
  } catch (err) {
    if (isLarkTransportDisabledError(err)) {
      return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled' });
    }
    return jsonRes(res, 502, { ok: false, error: ipcErrorText(err) });
  }
}, NOT_BOUND_BODY.okFalse));

// ─── Oncall bindings (dashboard) ───────────────────────────────────────────
// PUT  /api/oncall/:chatId  body: {workingDir} — bind or update workingDir
// DELETE /api/oncall/:chatId — unbind
//
// Auth: dashboard's loopback token is the gate. No per-chat owner concept —
// allowedUsers governs who can operate via Lark too (see canOperate).

ipcRoute('PUT', '/api/oncall/:chatId', requireBoundBot(async (req, res, p) => {
  const body = await readJsonBodyOrBadJson<{ workingDir?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const workingDir = typeof body.workingDir === 'string' ? body.workingDir.trim() : '';
  if (!workingDir) return jsonRes(res, 400, { ok: false, error: 'workingDir_required' });

  // Same validation as /oncall bind in Lark — exists + is a directory.
  const v = validateWorkingDir(workingDir);
  if (!v.ok) return jsonRes(res, 400, { ok: false, error: v.error });
  const resolvedPath = v.resolvedPath;

  const r = await oncallStore.bindOncall(cachedLarkAppId, p.chatId, workingDir);
  if (!r.ok) return jsonRes(res, 400, r);
  jsonRes(res, 200, { ok: true, entry: r.entry, created: r.created, resolvedPath });
}));

ipcRoute('DELETE', '/api/oncall/:chatId', requireBoundBot(async (_req, res, p) => {
  // Idempotent: always succeeds. unbindOncall writes a tombstone into
  // defaultOncallAutoboundChats so the auto-bind judge won't reinstate this
  // chat on the next observation, even if it had no prior binding.
  const r = await oncallStore.unbindOncall(cachedLarkAppId, p.chatId);
  if (!r.ok) return jsonRes(res, 400, r);
  jsonRes(res, 200, { ok: true, wasBound: r.wasBound });
}));

// ─── Role management (dashboard) ───────────────────────────────────────────
// POST   /api/roles/batch   body: {chatIds: string[]} → role snapshots
// GET    /api/roles/:chatId  → role, injection, and dispatch-completion settings
// PUT    /api/roles/:chatId  body: {content?, compositionMode?, injectMode?, dispatchCompletionEnabled?}
// DELETE /api/roles/:chatId  → remove role file and metadata

const MAX_ROLE_BATCH_CHAT_IDS = 1_000;

function dashboardRolePayload(larkAppId: string, chatId: string, content = resolveRoleFile(larkAppId, chatId)): Record<string, unknown> {
  const effective = resolveRole(larkAppId, chatId, content);
  return {
    chatId,
    content,
    byteLength: content ? Buffer.byteLength(content, 'utf-8') : 0,
    hasRole: content !== null,
    injectMode: readRoleInjectMode(larkAppId, chatId),
    dispatchCompletionEnabled: readRoleDispatchCompletionEnabled(larkAppId, chatId),
    replyPrivately: readRoleReplyPrivately(larkAppId, chatId),
    privateReplyNotice: readRolePrivateReplyNotice(larkAppId, chatId),
    compositionMode: effective.compositionMode,
    effectiveTruncated: effective.effectiveTruncated,
    effectiveContent: effective.content,
    effectiveSource: effective.source,
    effectiveByteLength: effective.content ? Buffer.byteLength(effective.content, 'utf-8') : 0,
    hasEffectiveRole: effective.content !== null,
  };
}

ipcRoute('POST', '/api/roles/batch', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ chatIds?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (!Array.isArray(body.chatIds)) return jsonRes(res, 400, { ok: false, error: 'chat_ids_required' });
  if (body.chatIds.length > MAX_ROLE_BATCH_CHAT_IDS) {
    return jsonRes(res, 400, { ok: false, error: 'too_many_chat_ids' });
  }
  if (body.chatIds.some(chatId => typeof chatId !== 'string' || !isValidRoleChatId(chatId))) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  }
  const chatIds = [...new Set(body.chatIds as string[])];
  jsonRes(res, 200, { roles: chatIds.map(chatId => dashboardRolePayload(cachedLarkAppId!, chatId)) });
}));

ipcRoute('GET', '/api/roles/:chatId', requireBoundBot(async (_req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const role = readRoleFileStrict(cachedLarkAppId, p.chatId);
  if (role.kind === 'read-error') return jsonRes(res, 500, { ok: false, error: 'role_read_failed' });
  jsonRes(res, 200, dashboardRolePayload(cachedLarkAppId, p.chatId, role.kind === 'readable' ? role.content : null));
}));

ipcRoute('PUT', '/api/roles/:chatId', requireBoundBot(async (req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const body = await readJsonBodyOrBadJson<{ content?: unknown; compositionMode?: unknown; injectMode?: unknown; dispatchCompletionEnabled?: unknown; replyPrivately?: unknown; privateReplyNotice?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  // injectMode is a per-chat setting that can be updated on its own (no content)
  // — e.g. toggling "inject once" for a chat whose effective role is the team
  // default. Only 'every'/'once' are accepted; anything else is ignored.
  const injectMode: RoleInjectMode | undefined =
    body.injectMode === 'once' ? 'once' : body.injectMode === 'every' ? 'every' : undefined;
  const dispatchCompletionEnabled = typeof body.dispatchCompletionEnabled === 'boolean'
    ? body.dispatchCompletionEnabled
    : undefined;
  if (body.replyPrivately !== undefined && typeof body.replyPrivately !== 'boolean') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_reply_privately' });
  }
  if (body.privateReplyNotice !== undefined
    && (typeof body.privateReplyNotice !== 'string' || body.privateReplyNotice.length > 500)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_private_reply_notice' });
  }
  const { compositionMode } = body;
  if (compositionMode !== undefined && !isRoleCompositionMode(compositionMode)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_composition_mode' });
  }
  const hasContentField = typeof body.content === 'string';
  if (compositionMode !== undefined && body.content !== undefined && !hasContentField) {
    return jsonRes(res, 400, { ok: false, error: 'content_required' });
  }
  const content = hasContentField ? (body.content as string).trim() : '';
  if (compositionMode === undefined && !hasContentField && injectMode === undefined && dispatchCompletionEnabled === undefined
    && body.replyPrivately === undefined && body.privateReplyNotice === undefined) {
    return jsonRes(res, 400, { ok: false, error: 'role_setting_required' });
  }
  if (hasContentField && !content) return jsonRes(res, 400, { ok: false, error: 'content_required' });
  try {
    // 显式切换先校验并提交角色，设置各自从最新侧车读取。
    if (compositionMode !== undefined) writeRoleComposition(cachedLarkAppId, p.chatId, compositionMode, hasContentField ? content : undefined);
    if (typeof body.replyPrivately === 'boolean') writeRoleReplyPrivately(cachedLarkAppId, p.chatId, body.replyPrivately);
    if (typeof body.privateReplyNotice === 'string') writeRolePrivateReplyNotice(cachedLarkAppId, p.chatId, body.privateReplyNotice);
    if (compositionMode === undefined && hasContentField) writeRoleFile(cachedLarkAppId, p.chatId, content);
    if (injectMode !== undefined) writeRoleInjectMode(cachedLarkAppId, p.chatId, injectMode);
    if (dispatchCompletionEnabled !== undefined) writeRoleDispatchCompletionEnabled(cachedLarkAppId, p.chatId, dispatchCompletionEnabled);
    // `changed` reflects whether the role FILE (→ hasRole in the groups matrix)
    // was written. A metadata-only PUT touches just the .meta.json sidecar and
    // leaves hasRole untouched, so it reports changed:false — the dashboard uses
    // this to avoid needlessly busting its 30s groups-matrix snapshot.
    jsonRes(res, 200, { ok: true, changed: hasContentField });
  } catch (e) {
    jsonRes(res, e instanceof RoleContentRequiredError ? 400 : 500, { ok: false, error: String(e instanceof RoleContentRequiredError ? e.message : e) });
  }
}));

ipcRoute('DELETE', '/api/roles/:chatId', requireBoundBot(async (_req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const existed = deleteRoleFile(cachedLarkAppId, p.chatId);
  deleteRoleMeta(cachedLarkAppId, p.chatId);
  // `changed` mirrors `existed`: a DELETE that removed nothing didn't flip
  // hasRole, so the dashboard skips invalidating its groups-matrix snapshot.
  jsonRes(res, 200, { ok: true, existed, changed: existed });
}));

ipcRoute('GET', '/api/message-listeners/:chatId', requireBoundBot(async (_req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  jsonRes(res, 200, {
    chatId: p.chatId,
    listener: getMessageListenerConfig(cachedLarkAppId, p.chatId),
    maxPromptBytes: MAX_MESSAGE_LISTENER_PROMPT_BYTES,
  });
}));

ipcRoute('PUT', '/api/message-listeners/:chatId', requireBoundBot(async (req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const body = await readJsonBodyOrBadJson<unknown>(req, res);
  if (body === BAD_JSON) return;
  if (hasUntrustedPrecheckField(body)) return jsonRes(res, 403, { ok: false, error: 'precheck_local_config_only' });
  const update = sanitizeMessageListenerUpdate(body);
  if (!update) return jsonRes(res, 400, { ok: false, error: 'invalid_listener' });
  const validation = validateMessageListenerUpdate(update);
  if (!validation.ok) return jsonRes(res, 400, { ok: false, error: validation.reason });
  if (update.prompt && Buffer.byteLength(update.prompt, 'utf-8') > MAX_MESSAGE_LISTENER_PROMPT_BYTES) {
    return jsonRes(res, 400, { ok: false, error: 'prompt_too_large' });
  }
  const result = await updateMessageListenerConfig(cachedLarkAppId, p.chatId, update);
  if (!result.ok) return jsonRes(res, ['prompt_required', 'sender_required', 'preflight_codex_required'].includes(result.reason) ? 400 : 500, { ok: false, error: result.reason });
  jsonRes(res, 200, { ok: true, listener: result.listener });
}));

function dashboardHistoryMessageSender(message: any): { senderOpenId?: string; senderName?: string; senderTypeRaw?: string; senderIdType?: string } {
  const sender = message?.sender ?? {};
  // Prefer `open_bot_id` (present on bot senders when with_sender_name=true): it
  // is the bot's per-app open_id, matching /members/bots and the stored sender
  // filters. Mirrors historyMessageSender in event-dispatcher so preview and the
  // 30s poll resolve a third-party bot identically. See that fn for detail.
  const senderId = sender.open_bot_id ?? sender.id ?? sender.open_id ?? sender.user_id ?? sender.app_id
    ?? message?.sender_id?.open_id ?? message?.sender_id?.user_id ?? message?.sender_id?.app_id;
  const senderName = sender.sender_name ?? sender.name ?? sender.user_name ?? message?.sender_name;
  const rawIdType = sender.id_type ?? sender.sender_id_type;
  const senderIdType = sender.open_bot_id ? 'open_id' : rawIdType;
  const senderTypeRaw = sender.sender_type ?? message?.sender_type ?? (rawIdType === 'app_id' ? 'app' : undefined);
  return {
    senderOpenId: typeof senderId === 'string' ? senderId : undefined,
    senderName: typeof senderName === 'string' && senderName.trim() ? senderName.trim() : undefined,
    senderTypeRaw: typeof senderTypeRaw === 'string' ? senderTypeRaw : undefined,
    senderIdType: typeof senderIdType === 'string' ? senderIdType : undefined,
  };
}

function dashboardMessageCreateTimeMs(message: any): number | undefined {
  const value = Number(message?.create_time ?? message?.createTime);
  return Number.isFinite(value) ? value : undefined;
}

async function readMessageListenerPreviewRequest(req: IncomingMessage): Promise<
  | { ok: true; listener: NonNullable<ReturnType<typeof sanitizeMessageListenerUpdate>>; limit: number }
  | { ok: false; status: number; error: string }
> {
  let body: unknown;
  try { body = await readJsonBody(req); } catch { return { ok: false, status: 400, error: 'bad_json' }; }
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (hasUntrustedPrecheckField(raw)) return { ok: false, status: 403, error: 'precheck_local_config_only' };
  const listener = sanitizeMessageListenerUpdate(raw.listener ?? raw);
  if (!listener) return { ok: false, status: 400, error: 'invalid_listener' };
  const validation = validateMessageListenerUpdate(listener);
  if (!validation.ok) return { ok: false, status: 400, error: validation.reason };
  if (listener.prompt && Buffer.byteLength(listener.prompt, 'utf-8') > MAX_MESSAGE_LISTENER_PROMPT_BYTES) {
    return { ok: false, status: 400, error: 'prompt_too_large' };
  }
  return { ok: true, listener, limit: normalizeMessageListenerPreviewLimit(raw.limit) };
}


async function collectMessageListenerPreviewMatches(
  larkAppId: string,
  chatId: string,
  listener: NonNullable<ReturnType<typeof sanitizeMessageListenerUpdate>>,
  limit: number,
  options: { newestFirst?: boolean; signal?: AbortSignal } = {},
): Promise<MessageListenerPreviewMatch[]> {
  const bot = getBot(larkAppId);
  // Build the preview listener with the SAME builder the save path uses, so
  // preview can never drift from what the saved listener actually does. This
  // used to be a hand-copied object literal that silently omitted
  // contentPolicy: preview then ran with "no content filter" and reported
  // every message as a match (and run-preview forked real sessions for
  // messages the live listener would never wake on). Reusing the builder makes
  // the preview leg structurally immune to the next field added to the config.
  // Only `enabled` is overridden: an off draft is still previewable.
  const configured = messageListenerConfigFromUpdate(listener);
  // Blank prompt => nothing worth previewing: findMessageListenerForChat never
  // matches it, even once enabled.
  if (!configured) return [];
  const previewListener: MessageListenerConfig = { ...configured, enabled: true };
  const previewBot = {
    ...bot,
    config: {
      ...bot.config,
      globalMessageListener: previewListener,
      groupMessageListenerOverrides: {
        ...(bot.config.groupMessageListenerOverrides ?? {}),
        [chatId]: { mode: 'custom' as const, listener: previewListener },
      },
    },
  };
  const cutoff = Date.now() - MESSAGE_LISTENER_PREVIEW_WINDOW_MS;
  const messages = await listChatMessagesUntil(larkAppId, chatId, {
    pageSize: 50,
    ...(options.signal ? { signal: options.signal } : {}),
    stopAfter: (message, seenCount) => {
      const createdAt = dashboardMessageCreateTimeMs(message);
      return seenCount >= Math.max(100, limit * 5) ||
        (Number.isFinite(createdAt) && (createdAt as number) < cutoff);
    },
  });
  options.signal?.throwIfAborted();
  const candidateBotAppIds = collectListenerBotAppIds(messages, dashboardHistoryMessageSender);
  const appIdToOpenId = await buildListenerBotAppIdToOpenId(larkAppId, chatId, candidateBotAppIds);
  const matches: MessageListenerPreviewMatch[] = [];
  for (const message of options.newestFirst ? [...messages].reverse() : messages) {
    options.signal?.throwIfAborted();
    if (options.newestFirst && (dashboardMessageCreateTimeMs(message) ?? Infinity) < cutoff) continue;
    const messageId = String(message?.message_id ?? '');
    if (!messageId) continue;
    if (await shouldSilenceSubstituteHistoryMessage(larkAppId, chatId, message)) continue;
    const sender = dashboardHistoryMessageSender(message);
    const resolved = resolveListenerSenderIdentity(sender, appIdToOpenId);
    const match = await evaluateMessageListenerWithDocumentTitles({
      bot: previewBot, chatId, message,
      senderOpenId: resolved.senderOpenId,
      senderName: sender.senderName,
      senderTypeRaw: sender.senderTypeRaw,
      senderIdentityUnverified: resolved.identityUnverified,
    // Mirror realtime/poll routing: a message that explicitly @mentions this bot
    // hands off to normal @-routing, NOT the listener — so preview/run-preview
    // must apply the same gate (else preview over-counts and run-preview would
    // spawn a session for a message live routing never sends to the listener).
      explicitlyMentionedThisBot: messageMentionsBot(message, larkAppId, bot.botOpenId),
    });
    if (match) {
      matches.push({ ...match, messageId, createTime: message?.create_time ? String(message.create_time) : undefined });
      if (options.newestFirst && matches.length >= limit) break;
    }
  }
  matches.splice(0, Math.max(0, matches.length - limit));
  // The listener matcher extracts card text from the SIMPLIFIED history view,
  // which drops button jump URLs. The live delivery path (handleNewTopic) fixes
  // this by re-extracting after resolveNonsupportMessage merges the card's two
  // representations. Preview/run-preview do NOT go through handleNewTopic, so
  // apply the equivalent merge here: run-preview spawns REAL turns off
  // match.messageText, and preview display should show the same links the live
  // listener will. Only interactive cards need it; a resolver miss keeps the
  // match-time text. Resolve concurrently — each match is an independent fetch.
  await Promise.all(matches.map(async (match) => {
    if (match.msgType !== 'interactive') return;
    const merged = await resolveMergedCardContent(larkAppId, match.messageId).catch(() => null);
    if (merged?.text?.trim()) match.messageText = merged.text;
  }));
  return matches;
}

function publicMessageListenerMatch(match: MessageListenerPreviewMatch): Record<string, unknown> {
  return {
    messageId: match.messageId,
    createTime: match.createTime,
    messageText: match.messageText,
    messageTitle: match.messageTitle,
    msgType: match.msgType,
    senderOpenId: match.senderOpenId,
    senderName: match.senderName,
    senderType: match.senderType,
  };
}

ipcRoute('POST', '/api/message-listeners/:chatId/preview', requireBoundBot(async (req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const parsed = await readMessageListenerPreviewRequest(req);
  if (!parsed.ok) return jsonRes(res, parsed.status, { ok: false, error: parsed.error });
  try {
    const matches = await collectMessageListenerPreviewMatches(cachedLarkAppId, p.chatId, parsed.listener, parsed.limit);
    jsonRes(res, 200, {
      ok: true,
      requestedLimit: parsed.limit,
      matches: matches.map(publicMessageListenerMatch),
    });
  } catch (err) {
    jsonRes(res, 502, { ok: false, error: ipcErrorText(err) });
  }
}, NOT_BOUND_BODY.okFalse));

/** Receiver preview action options; history sender metadata is not this action's creator proof. */
export function messageListenerRunPreviewTriggerOptions(triggerId: string, _receiverBot: string, match: {
  messageId: string; senderOpenId?: string; senderType?: 'user' | 'bot'; replyMode?: string; autoCloseAfterCompletion?: boolean;
}): NonNullable<Parameters<typeof triggerSessionTurn>[2]> {
  return {
    stableTurnId: triggerId,
    creatorBirthAlarm: 'run_preview_history_is_not_birth_event',
    ...(match.replyMode === 'none' ? { messageListenerRun: { sourceMessageId: match.messageId, replyMode: 'none' as const } } : {}),
    messageListenerAutoClose: match.autoCloseAfterCompletion,
  };
}

ipcRoute('POST', '/api/message-listeners/:chatId/preflight-preview', requireBoundBot(async (req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const parsed = await readMessageListenerPreviewRequest(req);
  if (!parsed.ok) return jsonRes(res, parsed.status, { ok: false, error: parsed.error });
  const policy = parsed.listener.preflight;
  if (!policy?.enabled) return jsonRes(res, 400, { ok: false, error: 'preflight_prompt_required' });
  const appId = cachedLarkAppId;
  const bot = getBot(appId);
  if (!supportsListenerPreflight(bot.config)) {
    return jsonRes(res, 400, { ok: false, error: 'preflight_codex_required' });
  }
  const start = Date.now();
  try {
    const [match] = await runWithAbortDeadline('message listener preview history', 20_000, signal =>
      collectMessageListenerPreviewMatches(appId, p.chatId, parsed.listener, 1, { newestFirst: true, signal }),
    );
    if (!match) return jsonRes(res, 200, { ok: true, requestedLimit: 1, matches: [] });
    const detail = await getMessageDetail(appId, match.messageId, { userCardContent: false, timeoutMs: 10_000 });
    const current = detail?.items?.find((item: any) => item?.chat_id === p.chatId && item?.message_id === match.messageId);
    const preflight = current?.body
      ? await classifyListenerMessage(bot, p.chatId, {
          messageId: match.messageId,
          messageType: match.msgType,
          rawContent: listenerMessageRawContent(current),
          config: policy,
        }, { preview: true })
      : { decision: 'unavailable', elapsedMs: Date.now() - start };
    jsonRes(res, 200, { ok: true, requestedLimit: 1, matches: [], preflight });
  } catch (error) {
    const decision = error instanceof AbortDeadlineError ? 'timeout' : 'unavailable';
    jsonRes(res, 200, { ok: true, requestedLimit: 1, matches: [], preflight: { decision, elapsedMs: Date.now() - start } });
  }
}, NOT_BOUND_BODY.okFalse));
ipcRoute('POST', '/api/message-listeners/:chatId/run-preview', requireBoundBot(async (req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const activeSessions = getActiveSessionsRegistry();
  if (!activeSessions) return jsonRes(res, 503, { ok: false, error: 'active session registry unavailable' });
  const parsed = await readMessageListenerPreviewRequest(req);
  if (!parsed.ok) return jsonRes(res, parsed.status, { ok: false, error: parsed.error });
  try {
    const matches = await collectMessageListenerPreviewMatches(cachedLarkAppId, p.chatId, parsed.listener, parsed.limit);
    const run = createMessageListenerRunPreview(cachedLarkAppId, p.chatId, matches.map(match => match.messageId));
    const results = [];
    for (const match of matches) {
      const triggerId = createMessageListenerRunPreviewTurnId();
      // Register before worker IPC: even an immediately completed turn must
      // find its preview record.
      markMessageListenerRunPreviewTriggered(run.runId, match.messageId, { triggerId });
      try {
        const result = await triggerSessionTurn({
          source: {
            type: 'ui',
            connectorId: 'message-listener-preview',
            requestId: `listener-preview:${match.messageId}`,
            receivedAt: new Date().toISOString(),
          },
          target: {
            kind: 'turn',
            botId: cachedLarkAppId,
            chatId: p.chatId,
            rootMessageId: match.messageId,
          },
          envelope: {
            format: 'message_listener',
            sourceName: match.name || 'Message Listener Preview',
            trusted: false,
            payload: publicMessageListenerMatch(match),
            rawText: match.messageText,
          },
          instruction: renderMessageListenerInstruction(match),
          presentation: { topicMessage: null },
        }, { larkAppId: cachedLarkAppId, activeSessions }, messageListenerRunPreviewTriggerOptions(triggerId, cachedLarkAppId, match));
        const tracked = result.ok
          ? markMessageListenerRunPreviewTriggered(run.runId, match.messageId, {
              action: result.action,
              sessionId: result.target?.sessionId,
              triggerId: result.triggerId ?? triggerId,
            })
          : markMessageListenerRunPreviewFailed(run.runId, {
              messageId: match.messageId,
              sessionId: result.target?.sessionId,
              error: result.error,
            });
        results.push(tracked ?? {
          runId: run.runId,
          messageId: match.messageId,
          ok: result.ok,
          state: result.ok ? 'triggered' : 'failed',
          action: result.action,
          sessionId: result.target?.sessionId,
          triggerId: result.triggerId ?? triggerId,
          error: result.error,
        });
      } catch (err) {
        const error = ipcErrorText(err);
        const tracked = markMessageListenerRunPreviewFailed(run.runId, {
          messageId: match.messageId,
          error,
        });
        results.push(tracked ?? {
          runId: run.runId,
          messageId: match.messageId,
          ok: false,
          state: 'failed',
          error,
        });
      }
    }
    jsonRes(res, 200, {
      ok: results.every(result => result.ok),
      runId: run.runId,
      requestedLimit: parsed.limit,
      matches: matches.map(publicMessageListenerMatch),
      results,
    });
  } catch (err) {
    jsonRes(res, 502, { ok: false, error: ipcErrorText(err) });
  }
}, NOT_BOUND_BODY.okFalse));

ipcRoute('GET', '/api/message-listeners/:chatId/run-preview/:runId', requireBoundBot(async (_req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const run = getMessageListenerRunPreview(p.runId);
  if (!run || run.larkAppId !== cachedLarkAppId || run.chatId !== p.chatId) {
    return jsonRes(res, 404, { ok: false, error: 'not_found' });
  }
  jsonRes(res, 200, {
    ok: true,
    runId: run.runId,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    results: run.results,
  });
}, NOT_BOUND_BODY.okFalse));


// ─── 文档评论监听（doc-watches） ─────────────────────────────────────────────
// 与飞书侧 `/watch-comment` 同一份存储、同一套语义，只是换了操作面。
//
// 授权边界：这些路由不在 dashboard 的 PUBLIC_READ_PATHS 白名单，未认证访客在
// decideDashboardAuth 已被 401；写操作还要过 canManageHost。本 IPC 面整体挂 HMAC，
// 唯一持密钥的调用方是 dashboard 进程。协管者能改（与 settings/schedules/groups 同
// 口径）；要收紧成仅 owner 应在 dashboard 侧用 legacyAuthed，而不是在这里判。
//
// 单写者不变量：dashboard 是独立进程，而订阅表写者只有 daemon。所有写入必须像这样
// 经 IPC 回到 daemon 执行，dashboard 侧绝不能直接 import store 写盘。

/** file_token 形状闸（同 parseDocRef 的 RAW_TOKEN_RE，另收上限防超长键撑大订阅表）。 */
const DOC_WATCH_FILE_TOKEN_RE = /^[A-Za-z0-9]{20,64}$/;
function isValidDocFileToken(token: string): boolean {
  return DOC_WATCH_FILE_TOKEN_RE.test(token);
}

/** 一行订阅投影给 dashboard，只暴露界面要的字段。 */
function composeDocWatchRow(sub: DocSubscription): Record<string, unknown> {
  return {
    fileToken: sub.fileToken,
    fileType: sub.fileType,
    docTitle: sub.docTitle,
    commentTriggerMode: sub.commentTriggerMode,
    managedBy: sub.managedBy ?? 'subscribe-lark-doc',
    workingDir: sub.workingDir,
    chatId: sub.chatId,
    scope: sub.scope,
    // 落点锚：界面据此区分「绑在真实飞书话题/群」与「独立文档 watch 会话」。
    sessionAnchor: sub.sessionAnchor,
    sessionId: sub.sessionId,
    ownerOpenId: sub.ownerOpenId,
    createdAt: sub.createdAt,
    lastActivityAt: sub.lastActivityAt,
    lastOutcome: sub.lastOutcome,
    lastError: sub.lastError,
    lastDispatchAt: sub.lastDispatchAt,
    dispatchCount: sub.dispatchCount ?? 0,
    pollBaselineReady: sub.pollBaselineReady,
    pollCursorAt: sub.pollCursorAt,
    autoCreated: sub.autoCreated === true,
    autoCreatedBy: sub.autoCreatedBy,
    autoCreatedAt: sub.autoCreatedAt,
    larkAppId: cachedLarkAppId,
  };
}

ipcRoute('GET', '/api/doc-watches', requireBoundBot((_req, res) => {
  let subs: DocSubscription[];
  try {
    subs = listAllDocSubscriptions(config.session.dataDir, cachedLarkAppId);
  } catch (err) {
    return jsonRes(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
  const rows = subs
    .slice()
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .map(composeDocWatchRow);
  jsonRes(res, 200, { watches: rows });
}));

ipcRoute('PUT', '/api/doc-watches/:fileToken', requireBoundBot(async (req, res, p) => {
  if (!isValidDocFileToken(p.fileToken)) return jsonRes(res, 400, { ok: false, error: 'invalid_file_token' });
  const body = await readJsonBodyOrBadJson<any>(req, res);
  if (body === BAD_JSON) return;
  const mode = body?.commentTriggerMode;
  if (mode !== 'all' && mode !== 'mention-only' && mode !== 'owner-mention') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_mode' });
  }
  const existing = getDocSubscription(config.session.dataDir, cachedLarkAppId, p.fileToken);
  if (!existing) return jsonRes(res, 404, { ok: false, error: 'unknown_doc_watch' });
  // 切到 'all' 必须**先清游标、后改 mode**：mention-only 从不进轮询、游标可能极旧，
  // 若先改 mode 后清游标，两步不是一次原子写，一旦前者成功后者失败（ENOSPC/EIO），
  // 会留下「mode=all + 陈旧游标 + baselineReady=true」，poller 下一轮就从远古游标
  // 重放全部历史。先清游标则失败时 mode 仍是 mention-only、根本不进轮询，无重放窗口；
  // 在 mention-only 上清游标本身也无害（那个模式不读游标）。基线交给 poller 既有建
  // 基线分支重建，而不是在这里自取 latest（取失败会退化成重放全部历史）。
  if (isPollingDocTriggerMode(mode) && !isPollingDocTriggerMode(existing.commentTriggerMode)) {
    setDocCommentPollCursor(config.session.dataDir, cachedLarkAppId, p.fileToken, undefined, false);
  }
  if (!setCommentTriggerMode(config.session.dataDir, cachedLarkAppId, p.fileToken, mode)) {
    return jsonRes(res, 404, { ok: false, error: 'unknown_doc_watch' });
  }
  const updated = getDocSubscription(config.session.dataDir, cachedLarkAppId, p.fileToken);
  if (!updated) return jsonRes(res, 404, { ok: false, error: 'unknown_doc_watch' });
  logger.info(`[doc-comment] dashboard set mode=${mode} file=${p.fileToken.slice(0, 12)}${isPollingDocTriggerMode(mode) && !isPollingDocTriggerMode(existing.commentTriggerMode) ? ' (poll baseline reset)' : ''}`);
  jsonRes(res, 200, { ok: true, watch: composeDocWatchRow(updated) });
}));

ipcRoute('DELETE', '/api/doc-watches/:fileToken', requireBoundBot(async (_req, res, p) => {
  if (!isValidDocFileToken(p.fileToken)) return jsonRes(res, 400, { ok: false, error: 'invalid_file_token' });
  const removed = removeDocSubscription(config.session.dataDir, cachedLarkAppId, p.fileToken);
  if (!removed) return jsonRes(res, 404, { ok: false, error: 'unknown_doc_watch' });
  // watch-comment 只依赖应用级评论事件、没有远端订阅可退；旧 subscribe-lark-doc 族
  // 才有逐文件订阅。best-effort：远端退订失败也不该把本地记录留下（那才是幽灵监听）。
  if (removed.managedBy !== 'watch-comment') {
    try {
      await unsubscribeDocFile(cachedLarkAppId, { fileToken: removed.fileToken, fileType: removed.fileType });
    } catch (err) {
      logger.warn(`[doc-comment] dashboard unwatch: remote unsubscribe failed for ${p.fileToken.slice(0, 12)}: ${err instanceof Error ? err.message : err}`);
    }
  }
  logger.info(`[doc-comment] dashboard unwatched file=${p.fileToken.slice(0, 12)} (managedBy=${removed.managedBy ?? 'subscribe-lark-doc'})`);
  jsonRes(res, 200, { ok: true, removed: composeDocWatchRow(removed) });
}));

ipcRoute('POST', '/api/doc-watches', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<any>(req, res);
  if (body === BAD_JSON) return;
  const docRef = typeof body?.docRef === 'string' ? body.docRef.trim() : '';
  if (!docRef) return jsonRes(res, 400, { ok: false, error: 'doc_ref_required' });
  const mode: CommentTriggerMode = body?.commentTriggerMode === 'all'
    ? 'all'
    : body?.commentTriggerMode === 'mention-only'
      ? 'mention-only'
      : (getBot(cachedLarkAppId).config.docSubscribeDefaultMode === 'all' ? 'all' : 'mention-only');

  // workingDir 走与 /cd、/watch-comment --dir 同一个校验器；刻意不开 autoCreate，
  // 贴错的路径不该被静默 mkdir 成空目录掩盖掉。
  let workingDir: string | undefined;
  if (typeof body?.workingDir === 'string' && body.workingDir.trim()) {
    const v = validateWorkingDir(body.workingDir.trim());
    if (!v.ok) return jsonRes(res, 400, { ok: false, error: 'invalid_working_dir', message: v.error });
    workingDir = v.resolvedPath;
  }

  let file: { fileToken: string; fileType: string };
  try {
    file = await resolveDocFile(cachedLarkAppId, docRef);
  } catch (err) {
    return jsonRes(res, 400, { ok: false, error: 'unresolvable_doc', message: err instanceof Error ? err.message : String(err) });
  }
  if (!isValidDocFileToken(file.fileToken)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_file_token' });
  }

  const existing = getDocSubscription(config.session.dataDir, cachedLarkAppId, file.fileToken);
  // ⚠️ 已绑**真实飞书会话**（话题/群）的订阅必须保住（F3）。文档原生 watch 用内部
  // anchor（旧 `doc:<token>` 或新 `doc:<token>:watch`），由 isDocNativeWatchSubscription
  // 统一识别；除此之外（真实 om_/oc_ 绑定）一律沿用，本次登记只改可配置部分。否则
  // 用户「改一下工作目录」就会把评论落点从群话题搬到独立文档会话，且界面无提示。
  const keepsExistingBinding = !!existing && !isDocNativeWatchSubscription(existing);
  const watchAnchor = docWatchAnchor(file.fileToken);

  const reuseBaseline = isPollingDocTriggerMode(mode)
    && existing?.managedBy === 'watch-comment'
    && isPollingDocTriggerMode(existing.commentTriggerMode)
    && existing.pollBaselineReady === true;

  const subscription: DocSubscription = {
    fileToken: file.fileToken,
    fileType: file.fileType,
    sessionAnchor: keepsExistingBinding ? existing!.sessionAnchor : watchAnchor,
    sessionId: keepsExistingBinding ? existing!.sessionId : undefined,
    scope: keepsExistingBinding ? existing!.scope : 'chat',
    chatId: keepsExistingBinding ? existing!.chatId : watchAnchor,
    commentTriggerMode: mode,
    managedBy: 'watch-comment',
    // 沿用原绑定时也沿用原 ownerOpenId（它会被 auto-create session 当 session owner）；
    // 新建时记本 app 的真人 owner。open_id 是 app-scoped，不能搬别处的 ou_。
    ownerOpenId: keepsExistingBinding ? existing!.ownerOpenId : getOwnerOpenId(cachedLarkAppId),
    workingDir: workingDir ?? existing?.workingDir ?? getBot(cachedLarkAppId).config.docRepoMap?.[file.fileToken],
    pollCursorAt: reuseBaseline ? existing?.pollCursorAt : undefined,
    pollCursorReplyId: reuseBaseline ? existing?.pollCursorReplyId : undefined,
    pollBaselineReady: isPollingDocTriggerMode(mode) ? (reuseBaseline ? true : false) : undefined,
    createdAt: existing?.createdAt ?? Date.now(),
    // 溯源显式透传（F2）：dashboard 只改配置、不改变「这一行怎么产生的」，陌生人 @
    // 出来的 auto-sub 经此保存后仍是 auto-sub。对比 /watch-comment 接管刻意不传。
    autoCreated: existing?.autoCreated,
    autoCreatedBy: existing?.autoCreatedBy,
    autoCreatedAt: existing?.autoCreatedAt,
  };
  const title = await fetchDocTitle(cachedLarkAppId, file);
  if (title) subscription.docTitle = title;
  else if (existing?.docTitle) subscription.docTitle = existing.docTitle;

  // inheritRuntime：重新登记不清零投递计数/最近结局。未决 WS 投递由 put 内部另保。
  const { previous } = putDocSubscription(config.session.dataDir, cachedLarkAppId, subscription, { inheritRuntime: true });
  const reboundBinding = !!previous && previous.sessionAnchor !== subscription.sessionAnchor;
  logger.info(`[doc-comment] dashboard watch → ${file.fileType}:${file.fileToken.slice(0, 12)} mode=${mode}${subscription.workingDir ? ` wd=${subscription.workingDir}` : ''}${reboundBinding ? ' (rebound)' : previous ? ' (updated)' : ''}${keepsExistingBinding ? ` keep-binding=${existing!.scope}:${existing!.sessionAnchor.slice(0, 12)}` : ''}`);
  jsonRes(res, 200, {
    ok: true,
    watch: composeDocWatchRow(subscription),
    rebound: reboundBinding,
    // 界面据此提示「仍绑在原群话题，本次只改了模式/目录」。
    keptBinding: keepsExistingBinding,
  });
}));

ipcRoute('DELETE', '/api/message-listeners/:chatId', requireBoundBot(async (_req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const result = await updateMessageListenerConfig(cachedLarkAppId, p.chatId, { enabled: false, prompt: '' });
  if (!result.ok) return jsonRes(res, 500, { ok: false, error: result.reason });
  jsonRes(res, 200, { ok: true });
}));

// Bot-scoped listener APIs for the dedicated Dashboard page. The supervisor
// proxy selects a bot's IPC server; this process therefore uses cachedLarkAppId
// as the authoritative bot identity rather than accepting an app id from body.
ipcRoute('GET', '/api/global-message-listener', requireBoundBot(async (_req, res) => {
  jsonRes(res, 200, { listener: getGlobalMessageListenerConfig(cachedLarkAppId), maxPromptBytes: MAX_MESSAGE_LISTENER_PROMPT_BYTES });
}));

ipcRoute('PUT', '/api/global-message-listener', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<unknown>(req, res);
  if (body === BAD_JSON) return;
  if (hasUntrustedPrecheckField(body)) return jsonRes(res, 403, { ok: false, error: 'precheck_local_config_only' });
  const update = sanitizeMessageListenerUpdate(body);
  if (!update) return jsonRes(res, 400, { ok: false, error: 'invalid_listener' });
  const validation = validateMessageListenerUpdate(update);
  if (!validation.ok) return jsonRes(res, 400, { ok: false, error: validation.reason });
  if (update.prompt && Buffer.byteLength(update.prompt, 'utf-8') > MAX_MESSAGE_LISTENER_PROMPT_BYTES) return jsonRes(res, 400, { ok: false, error: 'prompt_too_large' });
  const result = await updateGlobalMessageListenerConfig(cachedLarkAppId, update);
  if (!result.ok) return jsonRes(res, result.reason === 'preflight_group_only' ? 400 : 500, { ok: false, error: result.reason });
  jsonRes(res, 200, { ok: true, listener: result.listener });
}));

ipcRoute('GET', '/api/group-message-listeners', requireBoundBot(async (_req, res) => {
  try {
    const chats = await groupsStore.listChats(cachedLarkAppId);
    jsonRes(res, 200, { groups: chats.map(chat => ({ chatId: chat.chatId, name: chat.name, mode: getGroupMessageListenerMode(cachedLarkAppId!, chat.chatId), listener: getMessageListenerConfig(cachedLarkAppId!, chat.chatId) })) });
  } catch (err) { jsonRes(res, 502, { ok: false, error: ipcErrorText(err) }); }
}));

ipcRoute('GET', '/api/group-message-listeners/:chatId', requireBoundBot(async (_req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  jsonRes(res, 200, { chatId: p.chatId, mode: getGroupMessageListenerMode(cachedLarkAppId, p.chatId), listener: getMessageListenerConfig(cachedLarkAppId, p.chatId) });
}));

ipcRoute('PUT', '/api/group-message-listeners/:chatId', requireBoundBot(async (req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const body = await readJsonBodyOrBadJson<any>(req, res);
  if (body === BAD_JSON) return;
  if (body?.mode === 'inherit' || body?.mode === 'disabled') {
    const result = await updateGroupMessageListenerMode(cachedLarkAppId, p.chatId, body.mode);
    return jsonRes(res, result.ok ? 200 : 500, result.ok ? { ok: true, mode: result.mode } : { ok: false, error: result.reason });
  }
  if (body?.mode !== 'custom') return jsonRes(res, 400, { ok: false, error: 'invalid_listener_mode' });
  if (hasUntrustedPrecheckField(body)) return jsonRes(res, 403, { ok: false, error: 'precheck_local_config_only' });
  const update = sanitizeMessageListenerUpdate(body.listener);
  if (!update) return jsonRes(res, 400, { ok: false, error: 'invalid_listener' });
  const validation = validateMessageListenerUpdate(update);
  if (!validation.ok) return jsonRes(res, 400, { ok: false, error: validation.reason });
  if (update.prompt && Buffer.byteLength(update.prompt, 'utf-8') > MAX_MESSAGE_LISTENER_PROMPT_BYTES) {
    return jsonRes(res, 400, { ok: false, error: 'prompt_too_large' });
  }
  const result = await saveCustomGroupMessageListener(cachedLarkAppId, p.chatId, update);
  if (!result.ok) return jsonRes(res, ['prompt_required', 'sender_required', 'preflight_codex_required'].includes(result.reason) ? 400 : 500, { ok: false, error: result.reason });
  // Answer from the same reads as GET: the page takes this as what the group now runs.
  jsonRes(res, 200, { ok: true, mode: getGroupMessageListenerMode(cachedLarkAppId, p.chatId), listener: getMessageListenerConfig(cachedLarkAppId, p.chatId) });
}));

// ─── 免@ 斜杠命令（commandTriggers） ──────────────────────────────────────
// per-bot 一份命令表 + 生效群范围。冲突判定只在服务端做：透传集按本 bot 的实际
// CLI 求值（resolvePassthroughCommands），前端自带一份必然过期。

ipcRoute('GET', '/api/command-triggers', requireBoundBot(async (_req, res) => {
  jsonRes(res, 200, { config: getCommandTriggerConfig(cachedLarkAppId) });
}));

ipcRoute('PUT', '/api/command-triggers', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<any>(req, res);
  if (body === BAD_JSON) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_body' });
  }
  const result = await updateCommandTriggerConfig(cachedLarkAppId, body, resolvePassthroughCommands(cachedLarkAppId));
  if (!result.ok) {
    const status = result.reason === 'bot_not_registered' || result.reason === 'bot_not_in_config' ? 500 : 400;
    return jsonRes(res, status, { ok: false, error: result.reason, detail: result.detail });
  }
  jsonRes(res, 200, { ok: true, config: result.config });
}));

// 群页的逐群开关：白名单模式下增删 chats，「所有群」模式下增删 excludedChats。
ipcRoute('PUT', '/api/command-triggers/chats/:chatId', requireBoundBot(async (req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  const body = await readJsonBodyOrBadJson<any>(req, res);
  if (body === BAD_JSON) return;
  const result = await setCommandTriggerChatEnabled(cachedLarkAppId, p.chatId, body?.enabled === true);
  if (!result.ok) {
    const status = result.reason === 'not_configured' || result.reason === 'last_chat_in_scope' ? 400 : 500;
    return jsonRes(res, status, { ok: false, error: result.reason });
  }
  jsonRes(res, 200, { ok: true, config: result.config });
}));

// 输入即校验：前端每敲一条命令问一次，拿到「这是 botmux 的哪类命令」再决定标红。
ipcRoute('GET', '/api/command-triggers/conflicts', requireBoundBot(async (req, res) => {
  const raw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('cmds') ?? '';
  const passthrough = resolvePassthroughCommands(cachedLarkAppId);
  const results = raw.split(',').map(s => s.trim()).filter(Boolean).map((item) => {
    const cmd = normalizeTriggerCommand(item);
    if (!cmd) return { input: item, valid: false as const, kind: null };
    return { input: item, valid: true as const, cmd, kind: reservedCommandKind(cmd, passthrough) };
  });
  jsonRes(res, 200, { results });
}));

ipcRoute('GET', '/api/groups/:chatId/members-display', requireBoundBot(async (_req, res, p) => {
  if (!isValidRoleChatId(p.chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  try {
    const members = await listChatMemberDisplays(cachedLarkAppId, p.chatId, config.chatBotDiscovery.listBotsApiTimeoutMs);
    // The list is this bot's viewpoint and includes the bot itself. Flag that
    // row so pickers can keep it out of "grant to" choices: exact chat grants
    // reject the receiver as its own subject (receiver_cannot_be_subject).
    // Keep selfOpenId authoritative when known, while falling back safely to
    // larkAppId when openId fell back to appId or before /bot/v3/info resolves
    // (requiring a unique larkAppId match so same-name external bots are not flagged).
    const selfOpenId = getBotOpenId(cachedLarkAppId);
    const selfAppMatches = members.filter(member => member.larkAppId === cachedLarkAppId).length;
    const isSelfMember = (member: (typeof members)[number]): boolean => (
      (Boolean(selfOpenId) && member.openId === selfOpenId)
      || (member.larkAppId === cachedLarkAppId && (
        member.openId === cachedLarkAppId
        || (!selfOpenId && selfAppMatches === 1)
      ))
    );
    jsonRes(res, 200, {
      members: members.map(member => (isSelfMember(member) ? { ...member, self: true } : member)),
    });
  } catch (err) {
    jsonRes(res, 502, { ok: false, error: ipcErrorText(err) });
  }
}));

// ─── Role profile management (dashboard) ──────────────────────────────────
// Profiles are authoring/storage helpers only; applying one writes this bot's
// entry into the selected chat role and does not alter runtime role layering.

ipcRoute('GET', '/api/role-profiles', requireBoundBot(async (_req, res) => {
  const profiles = listRoleProfiles(config.session.dataDir).map(p => ({
    ...p,
    hasCurrentBotEntry: readRoleProfileEntry(config.session.dataDir, p.profileId, cachedLarkAppId) !== null,
  }));
  jsonRes(res, 200, { profiles, larkAppId: cachedLarkAppId });
}));

ipcRoute('GET', '/api/role-profiles/:profileId', requireBoundBot(async (_req, res, p) => {
  if (!isValidRoleProfileId(p.profileId)) return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id' });
  const entries = listRoleProfileEntries(config.session.dataDir, p.profileId);
  jsonRes(res, 200, { profileId: p.profileId, entries });
}));

ipcRoute('GET', '/api/role-profiles/:profileId/:larkAppId', requireBoundBot(async (_req, res, p) => {
  if (p.larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'wrong_daemon' });
  if (!isValidRoleProfileId(p.profileId)) return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id' });
  const content = readRoleProfileEntry(config.session.dataDir, p.profileId, cachedLarkAppId);
  jsonRes(res, 200, {
    profileId: p.profileId,
    larkAppId: cachedLarkAppId,
    content,
    byteLength: content ? Buffer.byteLength(content, 'utf-8') : 0,
    hasEntry: content !== null,
  });
}));

ipcRoute('PUT', '/api/role-profiles/:profileId/:larkAppId', requireBoundBot(async (req, res, p) => {
  if (p.larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'wrong_daemon' });
  if (!isValidRoleProfileId(p.profileId)) return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id' });
  const body = await readJsonBodyOrBadJson<{ content?: unknown; allowEmpty?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  const allowEmpty = body.allowEmpty === true;
  if (!content && !allowEmpty) return jsonRes(res, 400, { ok: false, error: 'content_required' });
  try {
    writeRoleProfileEntry(config.session.dataDir, p.profileId, cachedLarkAppId, content, { allowEmpty });
    jsonRes(res, 200, { ok: true, byteLength: Math.min(Buffer.byteLength(content, 'utf-8'), MAX_ROLE_PROFILE_ENTRY_BYTES) });
  } catch (e) {
    jsonRes(res, 500, { ok: false, error: String(e) });
  }
}));

ipcRoute('DELETE', '/api/role-profiles/:profileId/:larkAppId', requireBoundBot(async (_req, res, p) => {
  if (p.larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'wrong_daemon' });
  if (!isValidRoleProfileId(p.profileId)) return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id' });
  const existed = deleteRoleProfileEntry(config.session.dataDir, p.profileId, cachedLarkAppId);
  deleteRoleProfileIfEmpty(config.session.dataDir, p.profileId);
  jsonRes(res, 200, { ok: true, existed });
}));

ipcRoute('POST', '/api/role-profiles/:profileId/apply', requireBoundBot(async (req, res, p) => {
  if (!isValidRoleProfileId(p.profileId)) return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id' });
  const body = await readJsonBodyOrBadJson<{ chatId?: unknown; larkAppId?: unknown; force?: unknown; preview?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const chatId = typeof body.chatId === 'string' && body.chatId.trim() ? body.chatId.trim() : '';
  const larkAppId = typeof body.larkAppId === 'string' && body.larkAppId.trim() ? body.larkAppId.trim() : '';
  if (!chatId || !larkAppId) return jsonRes(res, 400, { ok: false, error: 'chatId_and_larkAppId_required' });
  if (!isValidRoleChatId(chatId)) return jsonRes(res, 400, { ok: false, error: 'invalid_chat_id' });
  if (larkAppId !== cachedLarkAppId) return jsonRes(res, 403, { ok: false, error: 'wrong_daemon' });
  const content = readRoleProfileEntry(config.session.dataDir, p.profileId, cachedLarkAppId);
  if (content === null) return jsonRes(res, 200, { ok: false, error: 'missing_entry', changed: false });
  const target = content ? readRoleFileStrict(cachedLarkAppId, chatId) : null;
  if (target?.kind === 'read-error') return jsonRes(res, 500, { ok: false, error: 'role_read_failed' });
  // 空条目沿用旧的清除行为，非空快照才需要解析当前正文。
  const existing = target ? target.kind === 'readable' : resolveRoleFile(cachedLarkAppId, chatId) !== null;
  const preview = body.preview === true;
  const force = body.force === true;
  if (preview) {
    return jsonRes(res, 200, {
      ok: true,
      preview: true,
      changed: false,
      wouldOverwrite: existing,
      wouldRefuse: existing && !force,
      content,
      byteLength: Buffer.byteLength(content, 'utf-8'),
    });
  }
  if (existing && !force) return jsonRes(res, 409, { ok: false, error: 'chat_role_exists', changed: false });
  if (!content) {
    const existed = deleteRoleFile(cachedLarkAppId, chatId);
    return jsonRes(res, 200, { ok: true, changed: existed, byteLength: 0, deleted: existed });
  }
  try {
    writeRoleComposition(cachedLarkAppId, chatId, 'replace', content);
  } catch (e) {
    return jsonRes(res, 500, { ok: false, error: String(e) });
  }
  jsonRes(res, 200, { ok: true, changed: true, byteLength: Buffer.byteLength(content, 'utf-8') });
}));

// ─── Native Lark slash-command catalog (dashboard) ─────────────────────────
// 应用级原生 Slash 命令面板：经本 daemon 自己的飞书 client 读写，每个 Bot 绑定自己
// 的应用凭证。所需 scope 是可选的——缺失 / 租户未进灰度时返回 200 + available:false
// （面板降级为「不可用 + 开通深链」），绝不让它变成错误或影响其它功能。
// 批量同步只增不删；删除只走逐条显式 route，且服务端按命令名重新解析远端 ID。
function currentAppSlashCommandCatalog(): AppSlashCommandSpec[] {
  const config = getBot(cachedLarkAppId).config;
  return buildAppSlashCommandCatalog({
    cliId: config.cliId,
    locale: localeForBot(cachedLarkAppId),
    pluginCommands: pluginCommandGateway.list(cachedLarkAppId),
  });
}

function appSlashCommandPermissionUrls(): { read: string; write: string } {
  const brand = getBotBrand(cachedLarkAppId);
  return {
    read: buildScopeDeepLink(cachedLarkAppId, APP_SLASH_COMMAND_READ_SCOPE, brand),
    write: buildScopeDeepLink(cachedLarkAppId, APP_SLASH_COMMAND_WRITE_SCOPE, brand),
  };
}

function appSlashUnavailableBody(catalog: AppSlashCommandSpec[], unavailable: AppSlashCommandUnavailable) {
  return {
    available: false,
    reason: unavailable.reason,
    missingScopes: unavailable.missingScopes,
    ...unknownAppSlashCommandSnapshot(catalog),
    // core-only 没有可开通的权限：开权限链接只会误导。
    ...(unavailable.reason === 'core_only' ? {} : { permissionUrls: appSlashCommandPermissionUrls() }),
  };
}

/**
 * core-only（apiOnly）Bot 没有飞书连接，getBotClient() 必抛 LarkTransportDisabledError。
 * 在解析 client 之前按权威的 config.apiOnly 判定，返回只读的不可用态，而不是让它
 * 被 catch 成 502 + 开权限链接。处理了（已写响应）返回 true。
 */
function respondIfCoreOnly(res: ServerResponse, catalog: AppSlashCommandSpec[], isQuery: boolean): boolean {
  if (getBot(cachedLarkAppId).config.apiOnly !== true) return false;
  jsonRes(res, 200, {
    ok: isQuery,
    ...appSlashUnavailableBody(catalog, { reason: 'core_only', missingScopes: [] }),
  });
  return true;
}

function appSlashErrorResponse(
  res: ServerResponse,
  catalog: AppSlashCommandSpec[],
  error: unknown,
  isQuery: boolean,
): void {
  // 抛错只可能来自写之前「读远端清单」这一步：写请求的异常在操作边界折成逐条 report，
  // 写后刷新失败走 refreshError，故按 read 归类。
  const unavailable = classifyAppSlashCommandUnavailable(error, 'read');
  if (unavailable) {
    // 查询：ok:true，前端按降级态渲染；写操作：ok:false，本次操作没做成。
    return jsonRes(res, 200, { ok: isQuery, ...appSlashUnavailableBody(catalog, unavailable) });
  }
  return jsonRes(res, 502, {
    ok: false,
    available: true,
    error: appSlashCommandErrorMessage(error),
    ...unknownAppSlashCommandSnapshot(catalog),
    permissionUrls: appSlashCommandPermissionUrls(),
  });
}

function appSlashWriteResponse(res: ServerResponse, result: AppSlashCommandSyncResult, failureCode: string): void {
  const ok = result.report.failed === 0;
  const unavailable = ok ? null : classifyAppSlashCommandReport(result.report);
  return jsonRes(res, 200, {
    ok,
    available: true,
    ...result.snapshot,
    report: result.report,
    // 写结果已确认、只是事后刷新清单失败：单独暴露，不算写失败（ok 只看 report）。
    ...(result.refreshError ? { refreshError: result.refreshError } : {}),
    ...(ok ? {} : {
      error: unavailable ? unavailable.reason : failureCode,
      ...(unavailable ? { reason: unavailable.reason, missingScopes: unavailable.missingScopes } : {}),
      permissionUrls: appSlashCommandPermissionUrls(),
    }),
  });
}

async function readSlashCommandBody(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
  let body: { command?: unknown };
  try { body = await readJsonBody(req); }
  catch { jsonRes(res, 400, { ok: false, error: 'bad_json' }); return null; }
  if (typeof body?.command !== 'string' || !/^\/?[a-z0-9][a-z0-9_-]*$/i.test(body.command.trim())) {
    jsonRes(res, 400, { ok: false, error: 'invalid_slash_command' });
    return null;
  }
  return body.command.trim();
}

ipcRoute('GET', '/api/bot-slash-commands', async (_req, res) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  const catalog = currentAppSlashCommandCatalog();
  if (respondIfCoreOnly(res, catalog, true)) return;
  try {
    const snapshot = await inspectAppSlashCommands(cachedLarkAppId, catalog);
    return jsonRes(res, 200, { ok: true, available: true, ...snapshot });
  } catch (error) {
    return appSlashErrorResponse(res, catalog, error, true);
  }
});

ipcRoute('POST', '/api/bot-slash-commands/sync', async (_req, res) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  const catalog = currentAppSlashCommandCatalog();
  if (respondIfCoreOnly(res, catalog, false)) return;
  try {
    return appSlashWriteResponse(res, await syncAppSlashCommands(cachedLarkAppId, catalog), 'slash_command_sync_partial_failure');
  } catch (error) {
    return appSlashErrorResponse(res, catalog, error, false);
  }
});

ipcRoute('POST', '/api/bot-slash-commands/sync-one', async (req, res) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  const command = await readSlashCommandBody(req, res);
  if (command === null) return;
  const catalog = currentAppSlashCommandCatalog();
  if (respondIfCoreOnly(res, catalog, false)) return;
  if (!catalog.some(spec => spec.command === command.replace(/^\/+/, '').toLowerCase())) {
    return jsonRes(res, 400, { ok: false, error: 'slash_command_not_in_catalog' });
  }
  try {
    return appSlashWriteResponse(res, await syncAppSlashCommand(cachedLarkAppId, catalog, command), 'slash_command_sync_failed');
  } catch (error) {
    return appSlashErrorResponse(res, catalog, error, false);
  }
});

ipcRoute('POST', '/api/bot-slash-commands/delete', async (req, res) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { ok: false, error: 'larkAppId_not_set' });
  const command = await readSlashCommandBody(req, res);
  if (command === null) return;
  const catalog = currentAppSlashCommandCatalog();
  if (respondIfCoreOnly(res, catalog, false)) return;
  try {
    return appSlashWriteResponse(res, await deleteAppSlashCommand(cachedLarkAppId, catalog, command), 'slash_command_delete_failed');
  } catch (error) {
    return appSlashErrorResponse(res, catalog, error, false);
  }
});

// ─── Per-bot defaultOncall (dashboard) ─────────────────────────────────────
// GET  /api/bot-default-oncall → returns this daemon's current config
// （写入已迁到 PUT /api/bot-working-dir-mode，此处不再有 PUT）
//
// Forward-only policy: enabling does not backfill or distinguish "old vs new"
// chats. Any group the bot is in — present or future — auto-binds on its
// next observed topic if it has no existing oncall binding and is not in
// the tombstone list. `since` is stamped purely as informational metadata
// (UI shows "上次启用时间").

ipcRoute('GET', '/api/bot-default-oncall', requireBoundBot(async (_req, res) => {
  const { defaultOncall, autoboundChats, oncallChatCount } = oncallStore.getBotDefaultOncall(cachedLarkAppId);
  const cardPrefs = cardPrefsStore.getBotCardPrefs(cachedLarkAppId);
  const grantPrefs = grantPrefsStore.getBotGrantPrefs(cachedLarkAppId);
  let replyStyle: ReplyStyleConfig | null = null;
  try {
    const normalized = normalizeSparseReplyStyleConfig((getBot(cachedLarkAppId).config as any).replyStyle);
    replyStyle = normalized.config ?? null;
    for (const warning of normalized.warnings) logger.warn(`[reply-style] ${warning}`);
  } catch { /* missing registry entry → built-in defaults */ }
  let askOptionLayout: AskOptionLayout | null = null;
  try {
    const normalized = normalizeAskOptionLayout((getBot(cachedLarkAppId).config as any).askOptionLayout);
    askOptionLayout = normalized.layout ?? null;
    for (const warning of normalized.warnings) logger.warn(`[ask-option-layout] ${warning}`);
  } catch { /* missing registry entry → built-in compact default */ }
  let p2pMode: 'thread' | 'chat' | 'group' = 'chat';
  try {
    const configured = getBot(cachedLarkAppId).config.p2pMode;
    if (configured === 'thread' || configured === 'group') p2pMode = configured;
  } catch { /* default chat */ }
  // 最终回复投递方式：给 dashboard 的是**生效值**（显式配置 → 否则按 CLI 缺省，
  // doubao 缺省 transcript、其余 send）
  // + 该 CLI 的缺省值 + 当前 CLI 是否支持 transcript（dashboard 据此禁用开关并说明）。
  let replyDelivery: 'send' | 'transcript' = 'send';
  let replyDeliveryDefault: 'send' | 'transcript' = 'send';
  let replyDeliverySupported = false;
  try {
    const cfg = getBot(cachedLarkAppId).config;
    replyDelivery = effectiveReplyDelivery(cachedLarkAppId, cfg.cliId);
    replyDeliveryDefault = defaultReplyDeliveryFor(cfg.cliId);
    replyDeliverySupported = supportsTranscriptReplyDeliveryForBot(cfg.cliId, { sandbox: cfg.sandbox });
  } catch { /* default send */ }
  let codexAuthSync: 'shared' | 'isolated' = 'shared';
  try { if (getBot(cachedLarkAppId).config.codexAuthSync === 'isolated') codexAuthSync = 'isolated'; } catch { /* default shared */ }
  // Trigger-user CLI auth policy. Absent → null ("feature off"), which is what
  // the dashboard toggle renders as unchecked. It has to be echoed here or the
  // Bot Defaults page loses the setting on every refresh: the PUT persists it,
  // but this aggregate is the only thing the page reloads from.
  //
  // Already-normalized by the registry parser (enabled/tools/fallback always
  // present), and the policy carries no secret — just which tools it covers and
  // what to do for an unauthorized sender.
  let triggerUserAuth: TriggerUserAuthConfig | null = null;
  try { triggerUserAuth = getBot(cachedLarkAppId).config.triggerUserAuth ?? null; } catch { /* default off */ }
  let skillInjection: 'global' | 'prompt' | 'off' | null = null;
  // How this bot's CLI delivers botmux skills, so the dashboard can render the
  // control correctly: 'dynamic' = per-session --plugin-dir (claude-family, not
  // configurable); 'global' = global skills dir (codex-family, prompt/global/off
  // selectable); 'none' = CLI has no skill dir at all (control hidden).
  let skillInjectionSupport: 'dynamic' | 'global' | 'none' = 'none';
  try {
    const cfg = getBot(cachedLarkAppId).config;
    const s = cfg.skillInjection;
    if (s === 'global' || s === 'prompt' || s === 'off') skillInjection = s;
    skillInjectionSupport = resolveSkillInjectionSupport(cfg.cliId, cfg.cliPathOverride);
  } catch { /* unset → machine default; support → none */ }
  let cliId = '';
  let cliRuntime: CliRuntimeConfig | null = null;
  let cliPathOverride: string | null = null;
  let wrapperCli: string | null = null;
  let cliLaunchMode: BotConfig['cliLaunchMode'] | null = null;
  let model: string | null = null;
  let modelBackendVariant: 'standard' | 'max' | null = null;
  let reasoningEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | null = null;
  let codexProfile: string | null = null;
  let serviceTier: CodexServiceTier | null = null;
  let nativeSubagentRuntime: BotConfig['nativeSubagentRuntime'] | null = null;
  let traexAutoModel: BotConfig['traexAutoModel'] | null = null;
  let codexRpcInput: boolean | null = null;
  const codexRpcInputDefault = config.codexRpcInputDefault;
  // dsh runner turn timeout (ms). Only meaningful for the dsh adapter; exposed
  // so the dashboard can render the dsh-only field with its current value.
  let turnTimeoutMs: number | null = null;
  // dsh runtime variant ('official' | 'tui'). Only meaningful for the dsh CLI;
  // exposed so the dashboard can render the dsh 运行时 toggle.
  let dshRuntime: 'official' | 'tui' | null = null;
  let agentSelectionKey = '';
  try {
    const cfg = getBot(cachedLarkAppId).config;
    cliId = cfg.cliId;
    cliRuntime = cfg.cliRuntime ?? null;
    // Parsed structured runtimes mirror their executable into cliPathOverride
    // for legacy adapter call sites. Expose only a genuine legacy path here so
    // the Dashboard can render an explicit migration state instead of
    // misclassifying every structured runtime as legacy.
    cliPathOverride = !cfg.cliRuntime && typeof cfg.cliPathOverride === 'string' && cfg.cliPathOverride.trim()
      ? cfg.cliPathOverride
      : null;
    wrapperCli = typeof cfg.wrapperCli === 'string' && cfg.wrapperCli.trim() ? cfg.wrapperCli : null;
    cliLaunchMode = cfg.cliLaunchMode ?? null;
    model = typeof cfg.model === 'string' && cfg.model.trim() ? cfg.model : null;
    modelBackendVariant = isBackendVariantCliId(cfg.cliId)
      && (cfg.modelBackendVariant === 'standard' || cfg.modelBackendVariant === 'max')
      ? cfg.modelBackendVariant
      : null;
    reasoningEffort = cfg.reasoningEffort ?? null;
    codexProfile = cfg.codexProfile ?? null;
    serviceTier = cfg.serviceTier ?? null;
    traexAutoModel = cfg.traexAutoModel ?? null;
    codexRpcInput = cfg.codexRpcInput ?? null;
    const normalizedNativeSubagentRuntime = normalizeNativeSubagentRuntimePolicy(cfg.nativeSubagentRuntime);
    nativeSubagentRuntime = normalizedNativeSubagentRuntime.ok
      ? normalizedNativeSubagentRuntime.value ?? null
      : null;
    turnTimeoutMs = typeof cfg.turnTimeoutMs === 'number'
      && Number.isInteger(cfg.turnTimeoutMs) && cfg.turnTimeoutMs > 0
      ? cfg.turnTimeoutMs
      : null;
    dshRuntime = cfg.dshRuntime === 'tui' ? 'tui' : null;
    agentSelectionKey = selectionKeyForBot(cliId, wrapperCli ?? undefined, cliLaunchMode ?? undefined);
  } catch { /* no registered bot */ }
  let maxLiveWorkers: number | null = null;
  let idleSuspendMinutes: number | null = null;
  let sessionOwnerReminder = DEFAULT_SESSION_OWNER_REMINDER;
  /** Resolved long-task defaults are exposed even before the first console save. */
  let longTaskReminder = DEFAULT_LONG_TASK_REMINDER;
  try {
    const botConfig = getBot(cachedLarkAppId).config;
    const m = botConfig.maxLiveWorkers;
    if (typeof m === 'number' && Number.isInteger(m) && m > 0) maxLiveWorkers = m;
    const ttl = botConfig.idleSuspendMinutes;
    if (typeof ttl === 'number' && Number.isInteger(ttl) && ttl > 0) idleSuspendMinutes = ttl;
    sessionOwnerReminder = botConfig.sessionOwnerReminder ?? DEFAULT_SESSION_OWNER_REMINDER;
    longTaskReminder = botConfig.longTaskReminder ?? DEFAULT_LONG_TASK_REMINDER;
  } catch { /* default unlimited */ }
  let logicalSessionCount = 0;
  let residentSessionCount = 0;
  let dormantSessionCount = 0;
  let pendingTurnCount = 0;
  let usageQuotaSupported = cliReportsStatuslineQuota(cliId);
  let activeUsageLimit: { kind: 'usage' | 'rate'; retryAtMs: number; retryLabel?: string } | null = null;
  const nowLimitCheckMs = Date.now();
  const registry = getActiveSessionsRegistry();
  if (registry) {
    logicalSessionCount = registry.size;
    for (const ds of registry.values()) {
      if (ds.worker && !ds.worker.killed) residentSessionCount++;
      else if (!ds.session.queued) dormantSessionCount++;
      // A /cli selection or adopted local session can report quota even when the bot's default CLI cannot.
      if (!usageQuotaSupported && ds.larkAppId === cachedLarkAppId && ds.session.status === 'active'
        && (ds.initConfig?.backendType ?? ds.session.backendType) !== 'remote-runner') {
        usageQuotaSupported = cliReportsStatuslineQuota(
          ds.session.cliLaunchSnapshot?.cliId
          ?? ds.session.cliId ?? ds.session.adoptedFrom?.cliId ?? ds.adoptedFrom?.cliId ?? cliId,
        );
      }
      if (hasPendingSessionTurns(ds.session.sessionId) || ds.pendingTurnId !== undefined
        || hasUnacceptedCliInput(ds)) {
        pendingTurnCount++;
      }
      const lim = ds.usageLimit;
      if (lim?.limited && !lim.retryReady && lim.retryAtMs > nowLimitCheckMs) {
        // Prefer account-wide 'usage' limits over transient 'rate' limits; among same kind pick latest reset.
        if (
          !activeUsageLimit
          || (lim.kind === 'usage' && activeUsageLimit.kind !== 'usage')
          || (lim.kind === activeUsageLimit.kind && lim.retryAtMs > activeUsageLimit.retryAtMs)
        ) {
          activeUsageLimit = {
            kind: lim.kind,
            retryAtMs: lim.retryAtMs,
            ...(lim.retryLabel ? { retryLabel: lim.retryLabel } : {}),
          };
        }
      }
    }
  }
  // startupCommands → newline-joined for the dashboard textarea (one per line).
  let startupCommands = '';
  try {
    const sc = getBot(cachedLarkAppId).config.startupCommands;
    if (Array.isArray(sc) && sc.length) startupCommands = sc.join('\n');
  } catch { /* none */ }
  // customPassthroughCommands / disabledPassthroughCommands / canTalkDaemonCommands → space-joined for the
  // dashboard slash-command editors. Empty string = not configured (回默认).
  let customPassthroughCommands = '';
  let disabledPassthroughCommands = '';
  let canTalkDaemonCommands = '';
  try {
    const cfg = getBot(cachedLarkAppId).config;
    if (Array.isArray(cfg.customPassthroughCommands) && cfg.customPassthroughCommands.length) {
      customPassthroughCommands = cfg.customPassthroughCommands.join(' ');
    }
    if (Array.isArray(cfg.disabledPassthroughCommands) && cfg.disabledPassthroughCommands.length) {
      disabledPassthroughCommands = cfg.disabledPassthroughCommands.join(' ');
    }
    if (Array.isArray(cfg.canTalkDaemonCommands) && cfg.canTalkDaemonCommands.length) {
      canTalkDaemonCommands = cfg.canTalkDaemonCommands.join(' ');
    }
  } catch { /* none */ }
  // Values are write-only in Dashboard; expose names for policy diagnosis.
  const env = '';
  let envRevision: string | undefined;
  let envKeys: string[] = [];
  try {
    const e = getBot(cachedLarkAppId).config.env;
    envRevision = botOneShotProbeEnv(process.env, getBot(cachedLarkAppId).config).fingerprint;
    if (e && typeof e === 'object') envKeys = Object.keys(e).sort();
  } catch { /* none */ }
  // defaultWorkingDir — the "仅默认目录" mode source. Mutually exclusive with
  // defaultOncall in the dashboard 3-way selector; the frontend derives the
  // current mode from (defaultOncall.enabled ? oncall : defaultWorkingDir ? default : off).
  let defaultWorkingDir: string | null = null;
  let defaultWorkingDirAutoWorktree = false;
  let defaultWorkingDirAutoWorktreeNotify = true;
  try {
    const cfg = getBot(cachedLarkAppId).config;
    if (typeof cfg.defaultWorkingDir === 'string' && cfg.defaultWorkingDir.trim()) defaultWorkingDir = cfg.defaultWorkingDir;
    defaultWorkingDirAutoWorktree = cfg.defaultWorkingDirAutoWorktree === true;
    defaultWorkingDirAutoWorktreeNotify = cfg.defaultWorkingDirAutoWorktreeNotify !== false;
  } catch { /* none */ }
  // 展示名编辑框数据：displayName = 自定义备注名（null = 未设，跟随飞书名称）；
  // larkBotName = 飞书探测到的应用名（供 placeholder /「恢复默认」提示用）。
  let displayName: string | null = null;
  let larkBotName: string | null = null;
  try {
    const bot = getBot(cachedLarkAppId);
    displayName = bot.config.displayName ?? null;
    larkBotName = bot.botName ?? null;
  } catch { /* none */ }
  const sandboxPathsForDashboard = sandboxStore.getBotSandboxPaths(cachedLarkAppId);
  const currentBotConfig = getBot(cachedLarkAppId).config;
  jsonRes(res, 200, {
    larkAppId: cachedLarkAppId,
    apiOnly: currentBotConfig.apiOnly === true,
    commandTriggersConfigured: Boolean(currentBotConfig.commandTriggers?.commands.length),
    blockedUsersConfigured: Boolean(currentBotConfig.blockedUsers?.length),
    botName: getBotName(),
    displayName,
    larkBotName,
    cliId,
    cliRuntime,
    cliPathOverride,
    wrapperCli,
    localLauncherConfigSupported: true,
    antigravityTransport: currentBotConfig.env?.AGY_BOTMUX_TRANSPORT === 'acp' ? 'acp' : 'terminal',
    cliLaunchMode,
    model,
    modelBackendVariant,
    reasoningEffort,
    codexProfile,
    serviceTier,
    nativeSubagentRuntime,
    traexAutoModel,
    codexRpcInput,
    codexRpcInputDefault,
    codexRpcInputEffective: resolveBotCodexRpcInput({
      cliId, model: model ?? undefined, traexAutoModel, codexRpcInput, wrapperCli, cliLaunchMode,
    }, codexRpcInputDefault),
    traexAutoModelBlockedReason: null,
    turnTimeoutMs,
    dshRuntime,
    agentSelectionKey,
    defaultOncall: defaultOncall ?? { enabled: false, workingDir: '', since: 0 },
    // This is the same validated Bot-level fallback used by schedule creation;
    // the selected target chat may override it server-side through oncall.
    scheduleWorkingDir: (() => {
      const resolved = resolveDashboardScheduleWorkingDir(cachedLarkAppId);
      return resolved.ok ? resolved.workingDir : null;
    })(),
    // Private Dashboard payload only. File-backed preconditions must live under
    // this daemon-owned host directory; it is never derived from workingDir.
    schedulePreconditionFileRoot: schedulePreconditionTrustedFilesRoot(),
    defaultWorkingDir,
    defaultWorkingDirAutoWorktree,
    defaultWorkingDirAutoWorktreeNotify,
    // 「自动绑定机会已用过」的群数（含已解绑 / 切模式释放的），不是当前绑定数；
    // 当前绑定数是 oncallChatCount。
    autoboundChatCount: autoboundChats.length,
    oncallChatCount,
    // Shared-bot sandbox advice inputs (counts only, never identities).
    // resolvedAllowedUsers = effective admins (stale unresolvable entries do
    // not count); oncall / allowedChatGroups entries that are p2pMode='group'
    // session groups are excluded — their oncall binding only pins a workingDir
    // and the talk gate treats them as owner-only. The effective sandbox mode
    // is the WORKER's resolveLocalSandboxMode (global env + legacy readIsolation
    // folded in, remote backends exempt); localSandboxApplies silences the
    // advice for riff / remote-runner where no local sandbox can engage.
    ...(() => {
      try {
        const sBot = getBot(cachedLarkAppId);
        const sCfg = sBot.config;
        // Same pairing rule as the worker spawn: a remote CLI id dictates its
        // backend even with no explicit backendType; reconcile a local CLI on a
        // remote backend. cfg.mojo carries the provably-remote proof.
        const sBackendType = resolvePairedBackendId(sCfg.cliId, sCfg.backendType, config.daemon.backendType) ?? 'pty';
        // Worker spawn gate: a LOCAL backend can still refuse a file sandbox
        // (herdr / zellij / zmx / orca; local mojo without a remote proof).
        const sSandboxCapable = backendSandboxCompatibilityError({
          backendType: sBackendType as BackendType,
          cliId: sCfg.cliId,
          fileSandboxRequested: true,
          effectiveReadIsolationRequested: false,
          ...(sBackendType === 'mojo' ? { mojoConfig: sCfg.mojo } : {}),
        }) === undefined;
        return {
          allowedUsersCount: sBot.resolvedAllowedUsers.length,
          oncallSharedChatCount: listOncallChats(cachedLarkAppId).filter(c => !isSessionGroup(c.chatId)).length,
          allowedChatGroupsCount: (sCfg.allowedChatGroups ?? []).filter(id => !isSessionGroup(id)).length,
          localSandboxApplies: localSandboxApplies(sBackendType, sCfg.mojo),
          sandboxCapable: sSandboxCapable,
          effectiveSandboxMode: effectiveBotSandboxMode(sCfg),
        };
      } catch {
        return {
          allowedUsersCount: null, oncallSharedChatCount: null,
          allowedChatGroupsCount: null, localSandboxApplies: null, sandboxCapable: null, effectiveSandboxMode: null,
        };
      }
    })(),
    brandLabel: brandStore.getBotBrandLabel(cachedLarkAppId) ?? null,
    replyStyle,
    askOptionLayout,
    sandbox: sandboxStore.getBotSandbox(cachedLarkAppId),
    sandboxMode: sandboxStore.getBotSandboxMode(cachedLarkAppId),
    // Machine-wide BOTMUX_SANDBOX force the worker applies over this bot's own
    // selection (null = none). Lets the page say why "关闭" is not what runs.
    sandboxEnvForce: dashboardSandboxEnvForce(),
    scratchStorage: (() => { try { return getBot(cachedLarkAppId).config.scratchStorage ?? null; } catch { return null; } })(),
    scratchTmpfsSizeMb: (() => { try { return getBot(cachedLarkAppId).config.scratchTmpfsSizeMb ?? null; } catch { return null; } })(),
    scratchDenyPaths: (() => { try { return getBot(cachedLarkAppId).config.scratchDenyPaths ?? null; } catch { return null; } })(),
    scratchSupported: process.platform === 'linux' || process.platform === 'darwin',
    // Read-only host probe (no mounts, no bwrap): what scratch storage can work
    // on THIS daemon. Advice next to the choice; saving is never blocked on it.
    scratchCapability: (() => { try { return probeScratchCapability(); } catch { return null; } })(),
    codexAuthSync,
    // Per-bot archive override (null = inherit sessionCleanup.archiveCodex). Read
    // from the live config so a `/config set archiveCodex` shows up without reload.
    archiveCodex: (() => { try { const v = getBot(cachedLarkAppId).config.archiveCodex; return typeof v === 'boolean' ? v : null; } catch { return null; } })(),
    envPolicy: (() => { try { return getBot(cachedLarkAppId).config.envPolicy ?? { mode: 'inherit' }; } catch { return { mode: 'inherit' }; } })(),
    sandboxPaths: sandboxPathsForDashboard ?? null,
    // Already-stored readWrite entries the save path would now refuse; the
    // worker runs them as readOnly. Shown on the sandbox-paths section.
    sandboxPathsForbiddenReadWrite: findForbiddenReadWritePaths(
      sandboxPathsForDashboard?.readWrite,
    ),
    // Already-stored readOnly `/`: refused on save now, ignored by the worker.
    sandboxPathsReadOnlyRoot: findReadOnlyLauncherMountCovers(sandboxPathsForDashboard?.readOnly),
    sandboxNetworkPolicy: (() => { try { return getBot(cachedLarkAppId).config.sandboxNetworkPolicy ?? null; } catch { return null; } })(),
    sandboxNetworkPolicyPlatform: process.platform,
    // Inputs for the policy editor's starting template and its proxy hint.
    sandboxNetworkHostDns: process.platform === 'linux' ? hostDnsServers(path => readFileSync(path, 'utf8')) : [],
    sandboxNetworkProxyEnv: (() => {
      try {
        const botConfig = getBot(cachedLarkAppId).config;
        const backendType = (resolvePairedBackendId(botConfig.cliId, botConfig.backendType, config.daemon.backendType) ?? 'pty') as BackendType;
        // Same env view the worker's policy pre-check sees, so the template's
        // proxy hint includes the global sessionEnv layer and is never stale.
        return proxyEnvKeys(sessionNetworkPolicyEnvView(process.env, botConfig, backendType));
      } catch { return proxyEnvKeys(process.env); }
    })(),
    readIsolation: sandboxStore.getBotReadIsolation(cachedLarkAppId),
    // Full enforceability (adapter support + no wrapperCli + macOS) — the UI
    // disables the toggle wherever the worker would fail-close on it.
    readIsolationSupported: readIsolationEnforceable(cachedLarkAppId),
    backendType: backendTypeStore.getBotBackendType(cachedLarkAppId) ?? null,
    hcHerdrTabs: getBot(cachedLarkAppId).config.hcHerdrTabs === true,
    // herdr 放置块必须随聚合默认值回投影：PUT /api/bot-herdr 已把归一结果落盘
    // 并热更新内存，但这个聚合响应此前漏了 herdr 键，Dashboard 刷新后
    // HerdrConfigSection 只能读到 null 并回退成草稿默认值；此时再保存会用
    // 默认值覆盖已保存配置（#4994，与 #4986 的文档转交开关同类）。config.herdr
    // 在注册表解析与 PUT 归一两个入口都已 normalize（缺省/清除为 undefined），
    // 这里仅投影非敏感的归一对象，缺省给 null。
    herdr: getBot(cachedLarkAppId).config.herdr ?? null,
    // 没有覆盖时会话实际用的后端（BACKEND_TYPE / 自动探测）。Dashboard 判断零注入等
    // 依赖后端的能力时按「覆盖值，否则这个默认值」算生效后端。
    defaultBackendType: config.daemon.backendType,
    ...normalizeReplyFooter(cardPrefs),
    showReplyTiming: cardPrefs.showReplyTiming,
    usageDisplay: cardPrefs.usageDisplay,
    showUsageQuota: cardPrefs.showUsageQuota,
    // Whether this bot's CLI can produce native usage at all. When false the
    // dashboard hides the usage-display control (offering it would be a knob
    // that is always empty — the CLI has no resolvable transcript).
    usageSupported: cliSupportsNativeUsage(cliId),
    usageQuotaSupported,
    disableStreamingCard: cardPrefs.disableStreamingCard,
    replyCardMode: cardPrefs.replyCardMode,
    hiddenStreamingCardButtons: cardPrefs.hiddenStreamingCardButtons,
    streamingCardFoldedLayout: cardPrefs.streamingCardFoldedLayout,
    claudeEffortApplyNow: cardPrefs.claudeEffortApplyNow,
    claudeAdvisorButton: cardPrefs.claudeAdvisorButton,
    streamingCardAutoTitle: cardPrefs.streamingCardAutoTitle,
    pinStreamingCard: cardPrefs.pinStreamingCard,
    silentTurnReactions: cardPrefs.silentTurnReactions,
    receivedReactionEmoji: cardPrefs.receivedReactionEmoji,
    doneReactionEmoji: cardPrefs.doneReactionEmoji,
    suppressResumeSuccessNotice: cardPrefs.suppressResumeSuccessNotice,
    hideClosedCardWorkingDir: cardPrefs.hideClosedCardWorkingDir,
    hideClosedCardResumeCommand: cardPrefs.hideClosedCardResumeCommand,
    cardVisibilityWritePending: cardPrefs.cardVisibilityWritePending === true,
    codexAppCleanInput: cardPrefs.codexAppCleanInput,
    codexBrowser: cardPrefs.codexBrowser,
    codexBrowserAutoApproveOrigins: cardPrefs.codexBrowserAutoApproveOrigins,
    writableTerminalLinkInCard: cardPrefs.writableTerminalLinkInCard,
    goalStatusCard: cardPrefs.goalStatusCard,
    followUpReply: cardPrefs.followUpReply,
    foldBackgroundUpdates: cardPrefs.foldBackgroundUpdates,
    privateCard: cardPrefs.privateCard,
    replyCardActions: cardPrefs.replyCardActions,
    replyCardNextStep: cardPrefs.replyCardNextStep,
    replyCardRecap: cardPrefs.replyCardRecap,
    taskProgressInCard: cardPrefs.taskProgressInCard,
    taskProgressMinSteps: cardPrefs.taskProgressMinSteps,
    cotEnabled: cardPrefs.cotEnabled,
    replyCardShowTools: cardPrefs.replyCardShowTools,
    replyCardNativeCot: cardPrefs.replyCardNativeCot,
    senderTag: cardPrefs.senderTag,
    senderTagHideEmail: cardPrefs.senderTagHideEmail,
    hideLocalAddresses: cardPrefs.hideLocalAddresses,
    overloadAlert: cardPrefs.overloadAlert,
    botToBotSameDir: cardPrefs.botToBotSameDir,
    // Tri-state bot-to-bot serial queue override must round-trip through the
    // online oncall projection too: the dashboard aggregates this response into
    // the Bot Defaults row, and a missing field would make a saved true/false
    // snap back to "follow global" after every refetch.
    botToBotSerialInput: cardPrefs.botToBotSerialInput,
    autoInviteOwnerOnGroupAdd: cardPrefs.autoInviteOwnerOnGroupAdd,
    autoStartOnGroupJoin: cardPrefs.autoStartOnGroupJoin,
    autoStartOnGroupJoinPrompt: cardPrefs.autoStartOnGroupJoinPrompt,
    autoStartOnGroupJoinSeed: cardPrefs.autoStartOnGroupJoinSeed,
    // 当前生效的内置默认 seed 文案（按 bot locale），供前端 placeholder 展示。
    autoStartOnGroupJoinSeedDefault: t('daemon.auto_start_join_seed', undefined, localeForBot(cachedLarkAppId)),
    autoStartOnNewTopic: cardPrefs.autoStartOnNewTopic,
    chatManagerEnabled: cardPrefs.chatManagerEnabled,
    chatManagerSharedTopic: cardPrefs.chatManagerSharedTopic,
    autoStartExcludedChats: cardPrefs.autoStartExcludedChats,
    groupJoinCommandEnabled: cardPrefs.groupJoinCommandEnabled,
    groupJoinCommand: cardPrefs.groupJoinCommand,
    regularGroupReplyMode: cardPrefs.regularGroupReplyMode,
    regularGroupMentionMode: cardPrefs.regularGroupMentionMode,
    quotaFallbackBot: (() => {
      try { return getBot(cachedLarkAppId).config.quotaFallbackBot ?? null; }
      catch { return null; }
    })(),
    quotaFallbackChain: (() => {
      try { return getBot(cachedLarkAppId).config.quotaFallbackChain ?? null; }
      catch { return null; }
    })(),
    substituteMode: substituteModeStore.getBotSubstituteMode(cachedLarkAppId) ?? null,
    substituteIntentPlugin: (() => { try { return getBot(cachedLarkAppId).config.substituteIntentPlugin ?? null; } catch { return null; } })(),
    substituteTopicSessions: (() => { try { return getBot(cachedLarkAppId).config.substituteTopicSessions === true; } catch { return false; } })(),
    feedback: (() => { try { return getBot(cachedLarkAppId).config.feedback ?? null; } catch { return null; } })(),
    oncallGroup: (() => { try { return getBot(cachedLarkAppId).config.oncallGroup ?? null; } catch { return null; } })(),
    steward: (() => { try { return getBot(cachedLarkAppId).config.steward ?? null; } catch { return null; } })(),
    taskRouting: (() => { try { return getBot(cachedLarkAppId).config.taskRouting ?? null; } catch { return null; } })(),
    resolvedAllowedUsers: (() => { try { return [...getBot(cachedLarkAppId).resolvedAllowedUsers]; } catch { return []; } })(),
    oncallSelfImprovement: (() => { try { return getBot(cachedLarkAppId).config.oncallSelfImprovement ?? null; } catch { return null; } })(),
    ownerGroupFollow: (() => { try { return getBot(cachedLarkAppId).config.ownerGroupFollow ?? null; } catch { return null; } })(),
    noProgressNotify: (() => { try { return getBot(cachedLarkAppId).config.noProgressNotify ?? null; } catch { return null; } })(),
    executionConcurrency: (() => { try { return getBot(cachedLarkAppId).config.executionConcurrency ?? null; } catch { return null; } })(),
    promptCache: (() => { try { return getBot(cachedLarkAppId).config.promptCache ?? null; } catch { return null; } })(),
    providerRecovery: (() => { try { return getBot(cachedLarkAppId).config.providerRecovery ?? null; } catch { return null; } })(),
    docSubscribeDefaultMode: cardPrefs.docSubscribeDefaultMode,
    summaryMemory: cardPrefs.summaryMemory,
    summaryMemoryPath: cardPrefs.summaryMemoryPath,
    restrictGrantCommands: grantPrefs.restrictGrantCommands,
    autoGrantRequestCards: grantPrefs.autoGrantRequestCards,
    p2pOpen: grantPrefs.p2pOpen,
    grantRequestToOwnerDm: grantPrefs.grantRequestToOwnerDm,
    trustSameOwnerBots: grantPrefs.trustSameOwnerBots,
    grantDelegateBots: grantPrefs.grantDelegateBots,
    allowArbitraryMention: grantPrefs.allowArbitraryMention,
    scheduleCreateByTalkers: grantPrefs.scheduleCreateByTalkers,
    workflowAutoApproveHumanGates: grantPrefs.workflowAutoApproveHumanGates,
    autoApprovePermissionRequests: grantPrefs.autoApprovePermissionRequests,
    messageQuotaDefaultLimit: grantPrefs.messageQuotaDefaultLimit,
    grantDefaultDurationMs: grantPrefs.grantDefaultDurationMs,
    p2pMode,
    // Read-only compatibility field for stale Dashboard chunks: hook injection is now default-on.
    envelopeInjection: 'auto',
    triggerUserAuth,
    larkToolBinding: getBot(cachedLarkAppId).config.larkToolBinding !== false,
    larkBotDocumentDelivery: getBot(cachedLarkAppId).config.larkBotDocumentDelivery === true,
    larkUserOwnerFallback: getBot(cachedLarkAppId).config.larkUserOwnerFallback !== false,
    autoAvoidApproval: getBot(cachedLarkAppId).config.autoAvoidApproval !== false,
    topicUnavailablePolicy: getBot(cachedLarkAppId).config.topicUnavailablePolicy === 'stop' ? 'stop' : 'legacy',
    replyDelivery,
    replyDeliveryDefault,
    replyDeliverySupported,
    promptInjection: (() => { try { return getBot(cachedLarkAppId).config.promptInjection ?? 'default'; } catch { return 'default'; } })(),
    skillInjection,
    skillInjectionSupport,
    // Resolved machine-wide default → the dashboard shows it as the pre-selected
    // value when this bot has no explicit override (prompt/global/off).
    skillInjectionDefault: globalBuiltinSkillInjectionDefault(),
    maxLiveWorkers,
    idleSuspendMinutes,
    sessionOwnerReminder,
    longTaskReminder,
    sessionTag: (() => { try { return getBot(cachedLarkAppId).config.sessionTag ?? null; } catch { return null; } })(),
    logicalSessionCount,
    residentSessionCount,
    dormantSessionCount,
    pendingTurnCount,
    activeUsageLimit,
    startupCommands,
    defaultPassthroughCommands: [...resolvePassthroughCommands(
      cachedLarkAppId,
      undefined,
      false,
      // The Dashboard defaults list must match the adapter capability set for
      // the bot's configured Antigravity transport (ACP has no TUI modal lists).
      getBot(cachedLarkAppId).config.env?.AGY_BOTMUX_TRANSPORT === 'acp' ? 'acp' : 'terminal',
    )],
    customPassthroughCommands,
    disabledPassthroughCommands,
    canTalkDaemonCommands,
    bareRenamePassthrough: getBot(cachedLarkAppId).config.bareRenamePassthrough === true,
    launchShell: getBot(cachedLarkAppId).config.launchShell ?? '',
    env,
    envRevision,
    envKeys,
    riff: redactRiffForClient(getBot(cachedLarkAppId).config.riff),
    summaryRange: summaryRangeFromBotConfig(getBot(cachedLarkAppId).config),
    skills: getBot(cachedLarkAppId).config.skills ?? null,
  });
}));

type QuotaFallbackDashboardUpdate =
  | { ok: true; config: QuotaFallbackBotConfig | null }
  | { ok: false; error: string; reason?: string; cycle?: string[] };

// Per-bot quota fallback topology. The complete next bots.json generation is
// checked while the cross-process config lock is held, so two concurrent saves
// cannot each validate against stale state and jointly create A→B→A.
ipcRoute('PUT', '/api/bot-quota-fallback', requireBoundBot(async (req, res) => {
  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody(req);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_quota_fallback' });
    }
    body = raw as Record<string, unknown>;
  } catch {
    return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  }

  try {
    const result = await rmwBotEntry<QuotaFallbackDashboardUpdate>(cachedLarkAppId, (entry, all) => {
      if (body.enabled !== true) {
        delete entry.quotaFallbackBot;
        const cycle = findQuotaFallbackCycle(all);
        return cycle
          ? { write: false, result: { ok: false, error: 'quota_fallback_cycle', cycle } }
          : { write: true, result: { ok: true, config: null } };
      }

      const normalized = normalizeQuotaFallbackBotConfig(body, cachedLarkAppId);
      if (!normalized.config) {
        return {
          write: false,
          result: { ok: false, error: 'invalid_quota_fallback', reason: normalized.error },
        };
      }
      const target = all.find(candidate =>
        candidate?.larkAppId === normalized.config!.targetAppId
        && candidate?.apiOnly !== true
        && candidate?.activationPending !== true
        && candidate?.activationDeactivating === undefined
        && candidate?.activationStarting === undefined
        && candidate?.activationCommitted === undefined,
      );
      if (!target) {
        return { write: false, result: { ok: false, error: 'quota_fallback_target_not_local' } };
      }

      entry.quotaFallbackBot = normalized.config;
      const cycle = findQuotaFallbackCycle(all);
      if (cycle) {
        return { write: false, result: { ok: false, error: 'quota_fallback_cycle', cycle } };
      }
      return { write: true, result: { ok: true, config: normalized.config } };
    });
    if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.reason });
    if (!result.result.ok) {
      const status = result.result.error === 'quota_fallback_cycle' ? 409 : 400;
      return jsonRes(res, status, result.result);
    }
    getBot(cachedLarkAppId).config.quotaFallbackBot = result.result.config ?? undefined;
    jsonRes(res, 200, { ok: true, quotaFallbackBot: result.result.config });
  } catch (error: any) {
    jsonRes(res, 500, { ok: false, error: 'quota_fallback_save_failed', reason: ipcErrorText(error) });
  }
}, NOT_BOUND_BODY.okFalse));

// Per-bot same-bot CLI/model chain. Validated against the bot's own CLI, which
// is step 0 of the chain.
ipcRoute('PUT', '/api/bot-quota-fallback-chain', requireBoundBot(async (req, res) => {
  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody(req);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_quota_fallback_chain' });
    }
    body = raw as Record<string, unknown>;
  } catch {
    return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  }
  const bot = getBot(cachedLarkAppId).config;
  const normalized = body.enabled === true
    ? normalizeQuotaFallbackChainConfig(body, {
      cliId: bot.cliId, model: bot.model, backendType: bot.backendType, codexRpcInput: bot.codexRpcInput,
    })
    : {};
  if (body.enabled === true && !normalized.config) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_quota_fallback_chain', reason: normalized.error });
  }
  // bots.json tolerates an unknown notice at load (warn + thread fallback); a
  // dashboard write rejects the typo and leaves the stored config unchanged, so
  // the reason must not claim a fallback that did not happen.
  if ('warning' in normalized && normalized.warning) {
    return jsonRes(res, 400, {
      ok: false,
      error: 'invalid_quota_fallback_chain',
      reason: `quotaFallbackChain.notice must be one of ${QUOTA_FALLBACK_NOTICES.join(', ')}`,
    });
  }
  const config = normalized.config ?? null;
  try {
    const result = await rmwBotEntry(cachedLarkAppId, entry => {
      if (config) entry.quotaFallbackChain = config;
      else delete entry.quotaFallbackChain;
    });
    if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.reason });
    bot.quotaFallbackChain = config ?? undefined;
    jsonRes(res, 200, { ok: true, quotaFallbackChain: config });
  } catch (error: any) {
    jsonRes(res, 500, { ok: false, error: 'quota_fallback_chain_save_failed', reason: ipcErrorText(error) });
  }
}, NOT_BOUND_BODY.okFalse));

// Per-bot card-behaviour toggles. Body may carry any subset of booleans; only
// present keys are applied.
ipcRoute('PUT', '/api/bot-card-prefs', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{
    replyFooterEnabled?: unknown;
    replyFooterBrand?: unknown;
    replyFooterModel?: unknown;
    replyFooterEffortSource?: unknown;
    replyFooterUsage?: unknown;
    replyFooterRecipients?: unknown;
    replyFooterVoice?: unknown;
    showReplyTiming?: unknown;
    thinkingCardToolResult?: unknown;
    replyCardShowTools?: unknown;
    replyCardNativeCot?: unknown;
    usageDisplay?: unknown;
    showUsageQuota?: unknown;
    replyCardMode?: unknown;
    receivedReactionEmoji?: unknown;
    doneReactionEmoji?: unknown;
    disableStreamingCard?: unknown; streamingCardFoldedLayout?: unknown; claudeEffortApplyNow?: unknown; claudeAdvisorButton?: unknown; streamingCardAutoTitle?: unknown; hiddenStreamingCardButtons?: unknown; pinStreamingCard?: unknown; silentTurnReactions?: unknown; suppressResumeSuccessNotice?: unknown; hideClosedCardWorkingDir?: unknown; hideClosedCardResumeCommand?: unknown; codexAppCleanInput?: unknown; codexBrowser?: unknown; codexBrowserAutoApproveOrigins?: unknown; writableTerminalLinkInCard?: unknown; goalStatusCard?: unknown; followUpReply?: unknown; foldBackgroundUpdates?: unknown; privateCard?: unknown; replyCardActions?: unknown; replyCardNextStep?: unknown; replyCardRecap?: unknown; taskProgressInCard?: unknown; taskProgressMinSteps?: unknown; cotEnabled?: unknown; thinkingCard?: unknown;
    botToBotSerialInput?: unknown;
    botToBotSameDir?: unknown;
    autoStartOnGroupJoin?: unknown; autoStartOnGroupJoinPrompt?: unknown; autoStartOnGroupJoinSeed?: unknown; autoStartOnGroupJoinSeedDefault?: unknown; autoStartOnNewTopic?: unknown; autoStartExcludedChats?: unknown; autoInviteOwnerOnGroupAdd?: unknown;
    groupJoinCommandEnabled?: unknown; groupJoinCommand?: unknown;
    regularGroupReplyMode?: unknown; regularGroupMentionMode?: unknown; docSubscribeDefaultMode?: unknown;
    chatManagerEnabled?: unknown;
    chatManagerSharedTopic?: unknown;
    overloadAlert?: unknown; summaryMemory?: unknown; summaryMemoryPath?: unknown;
    senderTag?: unknown;
    senderTagHideEmail?: unknown;
    hideLocalAddresses?: unknown;
  }>(req, res);
  if (body === BAD_JSON) return;

  const patch: ReplyFooterPreferences & {
    showReplyTiming?: boolean;
    thinkingCardToolResult?: boolean;
    replyCardShowTools?: boolean;
    replyCardNativeCot?: boolean;
    usageDisplay?: UsageDisplayMode;
    showUsageQuota?: boolean;
    replyCardMode?: import('../services/turn-reply-card.js').ReplyCardMode;
    receivedReactionEmoji?: string | null;
    doneReactionEmoji?: string | null;
    disableStreamingCard?: boolean; streamingCardFoldedLayout?: boolean; claudeEffortApplyNow?: boolean; claudeAdvisorButton?: boolean; streamingCardAutoTitle?: boolean; hiddenStreamingCardButtons?: StreamingCardButtonId[]; pinStreamingCard?: boolean; silentTurnReactions?: boolean; suppressResumeSuccessNotice?: boolean; hideClosedCardWorkingDir?: boolean; hideClosedCardResumeCommand?: boolean; codexAppCleanInput?: boolean; codexBrowser?: boolean; codexBrowserAutoApproveOrigins?: boolean; writableTerminalLinkInCard?: boolean; goalStatusCard?: boolean; followUpReply?: boolean; foldBackgroundUpdates?: boolean; privateCard?: boolean; replyCardActions?: boolean; replyCardNextStep?: boolean; replyCardRecap?: boolean; taskProgressInCard?: boolean | null; taskProgressMinSteps?: number | null; cotEnabled?: boolean;
    botToBotSerialInput?: boolean | null;
    botToBotSameDir?: boolean;
    autoStartOnGroupJoin?: boolean; autoStartOnGroupJoinPrompt?: string; autoStartOnGroupJoinSeed?: string; autoStartOnNewTopic?: boolean; autoStartExcludedChats?: string[]; autoInviteOwnerOnGroupAdd?: boolean;
    groupJoinCommandEnabled?: boolean; groupJoinCommand?: string;
    regularGroupReplyMode?: ChatReplyMode; regularGroupMentionMode?: 'always' | 'topic' | 'never' | 'ambient';
    docSubscribeDefaultMode?: 'mention-only' | 'all';
    chatManagerEnabled?: boolean;
    chatManagerSharedTopic?: boolean;
    overloadAlert?: boolean; summaryMemory?: boolean; summaryMemoryPath?: string;
    senderTag?: boolean;
    senderTagHideEmail?: boolean;
    hideLocalAddresses?: boolean;
  } = {};
  for (const key of [...REPLY_FOOTER_KEYS, 'showReplyTiming'] as const) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'boolean') return jsonRes(res, 400, { ok: false, error: `invalid_${key}` });
      patch[key] = body[key];
    }
  }
  if (body.usageDisplay === 'streaming' || body.usageDisplay === 'footer' || body.usageDisplay === 'off') patch.usageDisplay = body.usageDisplay;
  if (body.showUsageQuota !== undefined) {
    if (typeof body.showUsageQuota !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_show_usage_quota' });
    }
    patch.showUsageQuota = body.showUsageQuota;
  }
  if (body.replyCardMode !== undefined) {
    if (body.replyCardMode !== 'legacy' && body.replyCardMode !== 'unified') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_reply_card_mode' });
    }
    patch.replyCardMode = body.replyCardMode;
  }
  if (typeof body.disableStreamingCard === 'boolean') patch.disableStreamingCard = body.disableStreamingCard;
  if (body.streamingCardFoldedLayout !== undefined) {
    if (typeof body.streamingCardFoldedLayout !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_streaming_card_folded_layout' });
    }
    patch.streamingCardFoldedLayout = body.streamingCardFoldedLayout;
  }
  if (body.streamingCardAutoTitle !== undefined) {
    if (typeof body.streamingCardAutoTitle !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_streaming_card_auto_title' });
    }
    patch.streamingCardAutoTitle = body.streamingCardAutoTitle;
  }
  if (Array.isArray(body.hiddenStreamingCardButtons)
      && body.hiddenStreamingCardButtons.every(isStreamingCardButtonId)) {
    patch.hiddenStreamingCardButtons = normalizeHiddenStreamingCardButtons(body.hiddenStreamingCardButtons) ?? [];
  }
  if (typeof body.claudeEffortApplyNow === 'boolean') patch.claudeEffortApplyNow = body.claudeEffortApplyNow;
  if (typeof body.claudeAdvisorButton === 'boolean') patch.claudeAdvisorButton = body.claudeAdvisorButton;
  if (typeof body.pinStreamingCard === 'boolean') patch.pinStreamingCard = body.pinStreamingCard;
  if (typeof body.botToBotSameDir === 'boolean') patch.botToBotSameDir = body.botToBotSameDir;
  if (typeof body.silentTurnReactions === 'boolean') patch.silentTurnReactions = body.silentTurnReactions;
  for (const key of REACTION_EMOJI_KEYS) {
    if (body[key] === undefined) continue;
    const parsed = parseReactionEmoji(body[key]);
    if (!parsed.ok) return jsonRes(res, 400, { ok: false, error: `invalid_${key}` });
    patch[key] = parsed.value;
  }
  if (body.hideClosedCardWorkingDir !== undefined) {
    if (typeof body.hideClosedCardWorkingDir !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_closed_card_working_dir_visibility' });
    }
    patch.hideClosedCardWorkingDir = body.hideClosedCardWorkingDir;
  }
  if (body.hideClosedCardResumeCommand !== undefined) {
    if (typeof body.hideClosedCardResumeCommand !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_closed_card_resume_command_visibility' });
    }
    patch.hideClosedCardResumeCommand = body.hideClosedCardResumeCommand;
  }
  if (typeof body.suppressResumeSuccessNotice === 'boolean') patch.suppressResumeSuccessNotice = body.suppressResumeSuccessNotice;
  if (typeof body.codexAppCleanInput === 'boolean') patch.codexAppCleanInput = body.codexAppCleanInput;
  if (typeof body.codexBrowser === 'boolean') {
    if (body.codexBrowser) {
      const config = getBot(cachedLarkAppId).config;
      if (config.cliId !== 'codex-app') {
        return jsonRes(res, 400, { ok: false, error: 'codex_browser_requires_codex_app' });
      }
      if (config.existingAppServer || sandboxBoolValue(config.sandbox) || config.readIsolation === true) {
        return jsonRes(res, 409, { ok: false, error: 'codex_browser_config_conflict' });
      }
    }
    patch.codexBrowser = body.codexBrowser;
  }
  if (body.codexBrowserAutoApproveOrigins !== undefined) {
    if (typeof body.codexBrowserAutoApproveOrigins !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_codex_browser_auto_approve_origins' });
    }
    const browserEnabled = body.codexBrowser ?? getBot(cachedLarkAppId).config.codexBrowser?.enabled === true;
    if (body.codexBrowserAutoApproveOrigins && !browserEnabled) {
      return jsonRes(res, 409, { ok: false, error: 'codex_browser_not_enabled' });
    }
    patch.codexBrowserAutoApproveOrigins = body.codexBrowserAutoApproveOrigins;
  }
  if (typeof body.thinkingCardToolResult === 'boolean') patch.thinkingCardToolResult = body.thinkingCardToolResult;
  if (body.replyCardNativeCot !== undefined) {
    if (typeof body.replyCardNativeCot !== 'boolean') return jsonRes(res, 400, { ok: false, error: 'replyCardNativeCot must be boolean' });
    patch.replyCardNativeCot = body.replyCardNativeCot;
  }
  if (typeof body.replyCardShowTools === 'boolean') patch.replyCardShowTools = body.replyCardShowTools;
  if (typeof body.writableTerminalLinkInCard === 'boolean') patch.writableTerminalLinkInCard = body.writableTerminalLinkInCard;
  if (typeof body.goalStatusCard === 'boolean') patch.goalStatusCard = body.goalStatusCard;
  if (typeof body.followUpReply === 'boolean') patch.followUpReply = body.followUpReply;
  if (body.foldBackgroundUpdates !== undefined) {
    if (typeof body.foldBackgroundUpdates !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_fold_background_updates' });
    }
    patch.foldBackgroundUpdates = body.foldBackgroundUpdates;
  }
  if (typeof body.privateCard === 'boolean') patch.privateCard = body.privateCard;
  if (typeof body.replyCardActions === 'boolean') patch.replyCardActions = body.replyCardActions;
  if (typeof body.replyCardNextStep === 'boolean') patch.replyCardNextStep = body.replyCardNextStep;
  if (typeof body.replyCardRecap === 'boolean') patch.replyCardRecap = body.replyCardRecap;
  if (body.taskProgressInCard !== undefined) {
    if (body.taskProgressInCard !== null && typeof body.taskProgressInCard !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_taskProgressInCard' });
    }
    patch.taskProgressInCard = body.taskProgressInCard;
  }
  if (body.botToBotSerialInput !== undefined) {
    // Tri-state: true/false pin the per-bot override; null clears it to inherit
    // the global botToBotSerialInput (default ON).
    if (body.botToBotSerialInput !== null && typeof body.botToBotSerialInput !== 'boolean') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_botToBotSerialInput' });
    }
    patch.botToBotSerialInput = body.botToBotSerialInput;
  }
  if (body.taskProgressMinSteps !== undefined) {
    if (body.taskProgressMinSteps !== null
      && (typeof body.taskProgressMinSteps !== 'number'
        || !Number.isInteger(body.taskProgressMinSteps)
        || body.taskProgressMinSteps < 2
        || body.taskProgressMinSteps > 10)) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_taskProgressMinSteps' });
    }
    patch.taskProgressMinSteps = body.taskProgressMinSteps;
  }
  if (typeof body.cotEnabled === 'boolean') patch.cotEnabled = body.cotEnabled;
  // [legacy-thinkingCard] 旧名请求仍接受；随 normalizeCotEnabled 一并移除（不早于 v3.33.0）。
  else if (typeof body.thinkingCard === 'boolean') patch.cotEnabled = body.thinkingCard;
  if (typeof body.senderTag === 'boolean') patch.senderTag = body.senderTag;
  if (typeof body.senderTagHideEmail === 'boolean') patch.senderTagHideEmail = body.senderTagHideEmail;
  if (typeof body.hideLocalAddresses === 'boolean') patch.hideLocalAddresses = body.hideLocalAddresses;
  if (typeof body.overloadAlert === 'boolean') patch.overloadAlert = body.overloadAlert;
  if (typeof body.summaryMemory === 'boolean') patch.summaryMemory = body.summaryMemory;
  if (typeof body.summaryMemoryPath === 'string') patch.summaryMemoryPath = body.summaryMemoryPath;
  if (typeof body.autoInviteOwnerOnGroupAdd === 'boolean') patch.autoInviteOwnerOnGroupAdd = body.autoInviteOwnerOnGroupAdd;
  if (typeof body.autoStartOnGroupJoin === 'boolean') patch.autoStartOnGroupJoin = body.autoStartOnGroupJoin;
  if (typeof body.autoStartOnGroupJoinPrompt === 'string') patch.autoStartOnGroupJoinPrompt = body.autoStartOnGroupJoinPrompt;
  if (typeof body.autoStartOnGroupJoinSeed === 'string') {
    // 编辑态软预填会把「当前生效的内置默认文案」直接填进输入框，因此一次顺手的
    // 保存（用户其实只想改上面的 prompt）会落盘一个内容恰等于默认的「自定义值」，
    // 把这个 bot 从「跟随动态默认」钉死成「锁定这一版文案」——升级改了默认文案
    // 它不再跟上，且 locale 切换后仍发旧语言那句。二者在 UI 上难以区分。
    //
    // 判定基准优先取前端回传的 seedDefault，即「这个页面当时实际预填给用户看的
    // 那句默认」。不能只跟服务端当刻的默认比：页面拿到 GET 之后 bot locale 若被
    // 改掉（/config lang，effect=immediate 且不发 bots.changed，配置页不会重拉，
    // 独立 React 页面也不卸载），软预填仍是旧语言那句，跟新 locale 的默认自然不
    // 相等，于是又被当成自定义写进去——正是本段要消除的 accidental pin，只是收窄
    // 成了 locale 时序窗口。回传值缺失（旧前端 / 非浏览器调用）时退回服务端默认。
    const seed = body.autoStartOnGroupJoinSeed;
    const presentedDefault = typeof body.autoStartOnGroupJoinSeedDefault === 'string'
      ? body.autoStartOnGroupJoinSeedDefault
      : '';
    const serverDefault = t('daemon.auto_start_join_seed', undefined, localeForBot(cachedLarkAppId));
    const looksDefault = seed.trim() === serverDefault.trim()
      || (presentedDefault.trim() !== '' && seed.trim() === presentedDefault.trim());
    patch.autoStartOnGroupJoinSeed = looksDefault ? '' : seed;
  }
  if (typeof body.autoStartOnNewTopic === 'boolean') patch.autoStartOnNewTopic = body.autoStartOnNewTopic;
  if (typeof body.chatManagerEnabled === 'boolean') patch.chatManagerEnabled = body.chatManagerEnabled;
  if (typeof body.chatManagerSharedTopic === 'boolean') patch.chatManagerSharedTopic = body.chatManagerSharedTopic;
  if (body.autoStartExcludedChats !== undefined) {
    if (!Array.isArray(body.autoStartExcludedChats) || body.autoStartExcludedChats.some(id => typeof id !== 'string' || !/^oc_[a-zA-Z0-9]+$/.test(id.trim()))) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_auto_start_excluded_chats' });
    }
    patch.autoStartExcludedChats = [...new Set(body.autoStartExcludedChats.map(id => id.trim()))];
  }
  if (typeof body.groupJoinCommandEnabled === 'boolean') patch.groupJoinCommandEnabled = body.groupJoinCommandEnabled;
  if (typeof body.groupJoinCommand === 'string') {
    // 解析不了的命令（未闭合引号）当场拒绝——否则保存成功、入群时才静默跑不起来。
    try {
      if (body.groupJoinCommand.trim()) parseHookCommand(body.groupJoinCommand);
    } catch {
      return jsonRes(res, 400, { ok: false, error: 'invalid_group_join_command' });
    }
    patch.groupJoinCommand = body.groupJoinCommand;
  }
  if (typeof body.regularGroupReplyMode === 'string') {
    const m = normalizeChatReplyMode(body.regularGroupReplyMode);
    if (m) patch.regularGroupReplyMode = m;
  }
  if (body.regularGroupMentionMode === 'always' || body.regularGroupMentionMode === 'topic' || body.regularGroupMentionMode === 'never' || body.regularGroupMentionMode === 'ambient') {
    patch.regularGroupMentionMode = body.regularGroupMentionMode;
  }
  if (body.docSubscribeDefaultMode === 'mention-only' || body.docSubscribeDefaultMode === 'all') {
    patch.docSubscribeDefaultMode = body.docSubscribeDefaultMode;
  }
  if (Object.keys(patch).length === 0) return jsonRes(res, 400, { ok: false, error: 'no_valid_fields' });

  const r = await cardPrefsStore.updateBotCardPrefs(cachedLarkAppId, patch);
  if (!r.ok) {
    const status = r.reason === 'codex_browser_config_conflict' || r.reason === 'codex_browser_not_enabled'
      || r.reason === 'existing_app_server_sandbox_conflict' ? 409 : 400;
    return jsonRes(res, status, { ok: false, error: r.reason });
  }
  jsonRes(res, 200, { ok: true, ...r.prefs });
}));

ipcRoute('PUT', '/api/bot-substitute-mode', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<unknown>(req, res);
  if (body === BAD_JSON) return;
  const rec = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  // Resolve the submitted email / union_id entries into runtime-matchable
  // open_ids (+ fresh display names) using this bot's own credentials before
  // persisting; unresolvable entries are dropped but reported back for the UI.
  const { targets, resolution, invalidAppId } = await substituteModeStore.resolveSubstituteTargets(
    cachedLarkAppId,
    rec.targets,
    { resolveRaw: resolveAllowedUsersWithMap, getProfile: getUserProfileStrict },
  );
  if (invalidAppId) return jsonRes(res, 400, { ok: false, error: 'invalid_app_id', resolution });
  const chats = Array.isArray(rec.chats)
    ? [...new Set(rec.chats.map(String).map(s => s.trim()).filter(Boolean))]
    : [];
  const excludedChats = Array.isArray(rec.excludedChats)
    ? [...new Set(rec.excludedChats.map(String).map(s => s.trim()).filter(Boolean))]
    : [];
  const senderInputs = rec.ignoredSenderOpenIds ?? [];
  if (!Array.isArray(senderInputs) || senderInputs.some(id => typeof id !== 'string' || !id.trim())) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_ignored_senders' });
  }
  let ignoredSenderOpenIds: string[] = [];
  if (senderInputs.length) {
    const inputs = [...new Set<string>(senderInputs.map(id => id.trim()))];
    const aliases = inputs.filter(id => !id.startsWith('ou_'));
    const resolved = aliases.length ? (await resolveAllowedUsersWithMap(cachedLarkAppId, aliases)).map : new Map<string, string>();
    const missing = aliases.filter(id => !resolved.has(id));
    if (missing.length) {
      return jsonRes(res, 400, { ok: false, error: 'unresolved_ignored_senders', resolution: missing.map(input => ({ input, ok: false })) });
    }
    ignoredSenderOpenIds = inputs.map(id => resolved.get(id) ?? id);
  }
  const r = await substituteModeStore.updateBotSubstituteMode(cachedLarkAppId, {
    enabled: rec.enabled === true,
    targets,
    keywords: rec.keywords,
    ignoreMentionsBetweenTargets: rec.ignoreMentionsBetweenTargets,
    ignoredSenderOpenIds,
    disclosure: rec.disclosure === 'none' ? 'none' : 'prefix',
    replyMode: rec.replyMode === 'quote' ? 'quote' : 'thread',
    disableControlCard: rec.disableControlCard === true,
    ...(chats.length ? { chats } : {}),
    ...(excludedChats.length ? { excludedChats } : {}),
    // 话题群开关：显式 false 才关（旧客户端不带字段 → normalize 缺省开）。
    topicGroups: rec.topicGroups,
    topicActiveSessionTrigger: rec.topicActiveSessionTrigger,
    // 两项可选路由能力随替身配置一起保存；缺省/空值由 store 清回默认。
    substituteIntentPlugin: rec.substituteIntentPlugin,
    substituteTopicSessions: rec.substituteTopicSessions,
  });
  if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason, resolution });
  jsonRes(res, 200, { ok: true, substituteMode: r.substituteMode, resolution });
}));

// Preview resolution for a single substitute target without persisting anything.
// Used by the dashboard to auto-fill name/avatar while the user is typing.
ipcRoute('POST', '/api/bot-substitute-targets/resolve', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<unknown>(req, res);
  if (body === BAD_JSON) return;
  const rec = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const target = rec.target && typeof rec.target === 'object' && !Array.isArray(rec.target) ? rec.target : {};
  const { resolution } = await substituteModeStore.resolveSubstituteTargets(
    cachedLarkAppId,
    [target],
    { resolveRaw: resolveAllowedUsersWithMap, getProfile: getUserProfileStrict },
  );
  jsonRes(res, 200, { ok: true, resolution: resolution[0] ?? null });
}));

// Per-bot explicit `/summary` history range. Body `{ limit, sinceHours }`.
ipcRoute('PUT', '/api/bot-summary-range', requireBoundBot(async (req, res) => {
  const raw = await readJsonBodyOrBadJson<unknown>(req, res);
  if (raw === BAD_JSON) return;
  const r = await updateDashboardSummaryRange(cachedLarkAppId, raw);
  if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
  jsonRes(res, 200, { ok: true, summaryRange: r.summaryRange });
}));

// Per-bot 授权偏好。Body 任意子集：
//   • restrictGrantCommands: boolean       — 限制被授权人只能纯对话
//   • autoGrantRequestCards: boolean       — 未授权 @ 被挡住时是否发 grant 申请卡
//   • p2pOpen: boolean                     — 私聊对话全开（talk-only；管理权仍只认 allowedUsers）
//   • grantRequestToOwnerDm: boolean       — 无管理员可点卡时申请卡转投 owner 私聊
//   • messageQuotaDefaultLimit: number|null — 授权卡访客额度覆盖（null = 卡片内置 3 条）；Oncall 恒不限额、不读它
//   • grantDefaultDurationMs: number|null   — 新授权默认有限时长（null = 产品默认 1 小时）
//   • trustSameOwnerBots: boolean          — 信任同一 owner 的同机 Bot（管理命令 + 点名授权）
//   • grantDelegateBots: string[]|null     — 委托授权外部 bot 名单（ou_/cli_）；[]/null = 清空
//   • scheduleCreateByTalkers: boolean     — 允许只能对话的真人为自己创建定时任务（默认关）
ipcRoute('PUT', '/api/bot-grant-prefs', requireBoundBot(async (req, res) => {
  const raw = await readJsonBodyOrBadJson<unknown>(req, res);
  if (raw === BAD_JSON) return;
  // 顶层必须是对象：JSON `null` / 数字 / 字符串等都拒（null 解引用会抛 → 500）。
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return jsonRes(res, 400, { ok: false, error: 'no_valid_fields' });
  }
  const body = raw as {
    restrictGrantCommands?: unknown;
    autoGrantRequestCards?: unknown;
    p2pOpen?: unknown;
    grantRequestToOwnerDm?: unknown;
    messageQuotaDefaultLimit?: unknown;
    grantDefaultDurationMs?: unknown;
    trustSameOwnerBots?: unknown;
    grantDelegateBots?: unknown;
    allowArbitraryMention?: unknown;
    scheduleCreateByTalkers?: unknown;
    workflowAutoApproveHumanGates?: unknown;
    autoApprovePermissionRequests?: unknown;
  };

  const patch: {
    restrictGrantCommands?: boolean;
    autoGrantRequestCards?: boolean;
    p2pOpen?: boolean;
    grantRequestToOwnerDm?: boolean;
    messageQuotaDefaultLimit?: number | null;
    grantDefaultDurationMs?: number | null;
    trustSameOwnerBots?: boolean;
    grantDelegateBots?: string[];
    allowArbitraryMention?: boolean;
    scheduleCreateByTalkers?: boolean;
    workflowAutoApproveHumanGates?: boolean;
    autoApprovePermissionRequests?: boolean;
  } = {};
  if (typeof body.restrictGrantCommands === 'boolean') patch.restrictGrantCommands = body.restrictGrantCommands;
  if (typeof body.autoGrantRequestCards === 'boolean') patch.autoGrantRequestCards = body.autoGrantRequestCards;
  if (typeof body.p2pOpen === 'boolean') patch.p2pOpen = body.p2pOpen;
  if (typeof body.grantRequestToOwnerDm === 'boolean') patch.grantRequestToOwnerDm = body.grantRequestToOwnerDm;
  if (typeof body.trustSameOwnerBots === 'boolean') patch.trustSameOwnerBots = body.trustSameOwnerBots;
  if (typeof body.allowArbitraryMention === 'boolean') patch.allowArbitraryMention = body.allowArbitraryMention;
  if (typeof body.scheduleCreateByTalkers === 'boolean') patch.scheduleCreateByTalkers = body.scheduleCreateByTalkers;
  if (typeof body.workflowAutoApproveHumanGates === 'boolean') patch.workflowAutoApproveHumanGates = body.workflowAutoApproveHumanGates;
  if (typeof body.autoApprovePermissionRequests === 'boolean') patch.autoApprovePermissionRequests = body.autoApprovePermissionRequests;
  // null = 清空名单；字符串数组 = 设定名单（store 内 trim/去空白/去重，空名单不写盘）。
  if (body.grantDelegateBots === null) patch.grantDelegateBots = [];
  else if (Array.isArray(body.grantDelegateBots) && body.grantDelegateBots.every((x): x is string => typeof x === 'string')) {
    patch.grantDelegateBots = body.grantDelegateBots;
  }
  // null（含 JSON null）= 恢复内置额度策略；number = 设定覆盖值（store 内校验 1–1000）。
  if (body.messageQuotaDefaultLimit === null) patch.messageQuotaDefaultLimit = null;
  else if (typeof body.messageQuotaDefaultLimit === 'number') patch.messageQuotaDefaultLimit = body.messageQuotaDefaultLimit;
  // null = 恢复产品默认 1 小时；number 由 store 按卡片有限选项白名单校验。
  if (body.grantDefaultDurationMs === null) patch.grantDefaultDurationMs = null;
  else if (typeof body.grantDefaultDurationMs === 'number') patch.grantDefaultDurationMs = body.grantDefaultDurationMs;
  if (Object.keys(patch).length === 0) return jsonRes(res, 400, { ok: false, error: 'no_valid_fields' });

  const r = await grantPrefsStore.updateBotGrantPrefs(cachedLarkAppId, patch);
  if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
  jsonRes(res, 200, { ok: true, ...r.prefs });
}));

// Per-bot card footer brand label. Body `{ brandLabel: string | null }`:
//   • string (incl. '')  → store verbatim ('' = brand off)
//   • null / absent      → clear the key (revert to default botmux brand)
ipcRoute('PUT', '/api/bot-brand-label', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ brandLabel?: unknown }>(req, res);
  if (body === BAD_JSON) return;

  const next: string | null = typeof body.brandLabel === 'string' ? body.brandLabel : null;
  const r = await brandStore.updateBotBrandLabel(cachedLarkAppId, next);
  if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
  jsonRes(res, 200, { ok: true, brandLabel: r.brandLabel });
}));

// Sparse per-bot reply-card style. Invalid hand edits are deliberately
// normalized field-by-field: cosmetic configuration must never make sends or
// the Dashboard fail. Missing/default fields are removed from bots.json.
ipcRoute('PUT', '/api/bot-reply-style', requireBoundBot(async (req, res) => {
  let body: unknown;
  try { body = await readJsonBody<unknown>(req, REPLY_STYLE_REQUEST_MAX_BYTES); }
  catch (err) {
    if (err instanceof JsonBodyTooLargeError) {
      return jsonRes(res, 413, { ok: false, error: 'body_too_large' });
    }
    return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  }
  if (!hasExactSafeJsonKeys(body, ['replyStyle'])) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_body' });
  }
  if (
    body.replyStyle !== null
    && (typeof body.replyStyle !== 'object' || Array.isArray(body.replyStyle))
  ) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_body' });
  }

  const normalized = normalizeSparseReplyStyleConfig(body.replyStyle);
  const next = normalized.config;
  try {
    const persisted = await rmwBotEntry(cachedLarkAppId, (entry: any) => {
      if (next) entry.replyStyle = next;
      else delete entry.replyStyle;
      return { write: true, result: next ?? null };
    });
    if (!persisted.ok) return jsonRes(res, 400, { ok: false, error: persisted.reason });
    // Keep the daemon registry aligned with disk so newly spawned or restarted
    // workers observe the change without requiring a daemon restart. Existing
    // workers intentionally retain their spawn-time BOTMUX_REPLY_STYLE snapshot.
    try {
      const liveConfig = getBot(cachedLarkAppId).config as any;
      if (next) liveConfig.replyStyle = next;
      else delete liveConfig.replyStyle;
    } catch { /* disk remains authoritative */ }
    for (const warning of normalized.warnings) logger.warn(`[reply-style] ${warning}`);
    jsonRes(res, 200, {
      ok: true,
      replyStyle: persisted.result,
      ...(normalized.warnings.length > 0 ? { warnings: normalized.warnings } : {}),
    });
  } catch (err: any) {
    jsonRes(res, 500, { ok: false, error: ipcErrorText(err) });
  }
}));

// Per-bot ask 选项按钮布局。Body `{ askOptionLayout: 'compact' | 'vertical' | null }`。
// 'compact'（默认）与 null 都会从 bots.json 删除该键（稀疏存储，缺省即紧凑）；
// 非法值直接 400——读取路径 fail-soft，但写入路径要让笔误显式失败。
ipcRoute('PUT', '/api/bot-ask-option-layout', requireBoundBot(async (req, res) => {
  let body: unknown;
  try { body = await readJsonBody<unknown>(req, ASK_OPTION_LAYOUT_REQUEST_MAX_BYTES); }
  catch (err) {
    if (err instanceof JsonBodyTooLargeError) {
      return jsonRes(res, 413, { ok: false, error: 'body_too_large' });
    }
    return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  }
  if (!hasExactSafeJsonKeys(body, ['askOptionLayout'])) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_body' });
  }
  const raw = body.askOptionLayout;
  if (raw !== null && raw !== undefined && !isAskOptionLayout(raw)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_layout' });
  }
  const next = raw === 'vertical' ? 'vertical' : null;
  try {
    const persisted = await rmwBotEntry(cachedLarkAppId, (entry: any) => {
      if (next) entry.askOptionLayout = next;
      else delete entry.askOptionLayout;
      return { write: true, result: next };
    });
    if (!persisted.ok) return jsonRes(res, 400, { ok: false, error: persisted.reason });
    // 与磁盘保持一致：ask 卡片在 daemon 进程内渲染，lookup 立即读到新值，
    // 无需重启任何 worker。
    try {
      const liveConfig = getBot(cachedLarkAppId).config as any;
      if (next) liveConfig.askOptionLayout = next;
      else delete liveConfig.askOptionLayout;
    } catch { /* disk remains authoritative */ }
    jsonRes(res, 200, { ok: true, askOptionLayout: persisted.result });
  } catch (err: any) {
    jsonRes(res, 500, { ok: false, error: ipcErrorText(err) });
  }
}));

// 机器人改名（dashboard 档案头 ✎ 入口）。Body `{ name: string }`。
// 主路径：daemon 注册的 renamer 走开放平台自动化真改飞书应用名（改基础信息 +
// 建版发布，群内显示名生效）；失败（Web 登录态过期 / 非协作者 / lark 租户等）
// 自动降级为仅改 botmux 展示名 displayName，并把原因作为 warning 返回给前端。
// 已发布但本地同步失败仍是 mode:feishu，带 localSyncError，绝不走本地降级。
// 响应：{ ok, mode: 'feishu'|'local', botName, larkBotName?, displayName?,
//          localSyncError?, warning?, message? }。
ipcRoute('PUT', '/api/bot-rename', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ name?: unknown }>(req, res);
  if (body === BAD_JSON) return;

  const spec = findConfigField('displayName');
  if (!spec) return jsonRes(res, 500, { ok: false, error: 'spec_missing' });
  const raw = typeof body.name === 'string' ? body.name.trim() : '';
  if (!raw) return jsonRes(res, 400, { ok: false, error: 'name_required' });
  // 长度等校验与 IM /config 入口共用（字段 spec 的 maxLen，coerceConfigValue 执行）。
  const c = coerceConfigValue(spec, raw);
  if (!c.ok) return jsonRes(res, 400, { ok: false, error: c.reason });
  const name = c.value as string;

  // 主路径：开放平台真改名（daemon 注册；成功时 daemon 侧已同步 botName /
  // descriptor / bots-info 并清掉冗余的 displayName）。
  if (botRenamer) {
    let renamed: BotRenameOutcome;
    try {
      renamed = await botRenamer(name);
    } catch (err) {
      renamed = { ok: false, reason: 'api_error', message: ipcErrorText(err) };
    }
    if (renamed.ok) {
      return jsonRes(res, 200, {
        ok: true,
        mode: 'feishu',
        botName: renamed.displayName || renamed.name,
        larkBotName: renamed.name,
        displayName: renamed.displayName ?? null,
        ...(renamed.localSyncError ? { localSyncError: renamed.localSyncError } : {}),
      });
    }
    // 降级：仅改 botmux 展示名，带上飞书侧失败原因让前端明示。
    const fallback = await applyConfigField(cachedLarkAppId, spec, name);
    if (!fallback.ok) return jsonRes(res, 400, { ok: false, error: fallback.reason, warning: renamed.reason, message: renamed.message });
    return jsonRes(res, 200, { ok: true, mode: 'local', botName: getBotName(), warning: renamed.reason, message: renamed.message });
  }

  // 无 renamer（daemon 未注册，理论上只在测试环境出现）→ 直接走本地展示名。
  const r = await applyConfigField(cachedLarkAppId, spec, name);
  if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
  jsonRes(res, 200, { ok: true, mode: 'local', botName: getBotName(), warning: 'renamer_not_wired' });
}));

// 机器人改头像（dashboard 档案头头像入口）。Body `{ imageBase64: string }`——
// 512×512 PNG 的 base64（可带 data URL 前缀，前端 canvas 归一化产出）。走开放
// 平台自动化真改飞书应用头像（上传图片 + 改基础信息 + 建版发布，群内头像生效）。
// 头像没有本地降级等价物：失败直接把结构化原因返回（no_session / session_expired
// 时前端引导扫码重登）。响应：{ ok, avatarUrl?, versionId? } | { ok:false, error, message }。
ipcRoute('PUT', '/api/bot-avatar', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ imageBase64?: unknown } | null>(req, res);
  if (body === BAD_JSON) return;

  // JSON 顶层可以是 null / 数组 / 标量——属性访问前先收窄成普通对象（400 而非 500）。
  const rawB64 = typeof body?.imageBase64 === 'string'
    ? body.imageBase64.replace(/^data:image\/[a-z+.-]+;base64,/i, '').trim()
    : '';
  if (!rawB64) return jsonRes(res, 400, { ok: false, error: 'image_required' });
  // 512×512 PNG 远小于此上限；超出即拒，避免把任意大 payload 灌进 console 上传。
  if (rawB64.length > 3_000_000) return jsonRes(res, 413, { ok: false, error: 'image_too_large' });
  const image = Buffer.from(rawB64, 'base64');

  if (!botAvatarChanger) return jsonRes(res, 501, { ok: false, error: 'avatar_not_wired' });
  let changed: BotAvatarOutcome;
  try {
    changed = await botAvatarChanger(image);
  } catch (err) {
    changed = { ok: false, reason: 'api_error', message: ipcErrorText(err) };
  }
  if (changed.ok) {
    return jsonRes(res, 200, { ok: true, avatarUrl: changed.avatarUrl, versionId: changed.versionId });
  }
  // invalid_image 是调用方参数问题（4xx），其余是飞书侧/环境失败（502）。
  const status = changed.reason === 'invalid_image' ? 400 : 502;
  jsonRes(res, status, { ok: false, error: changed.reason, message: changed.message });
}));

// 机器人多语言名片描述读/写（dashboard 档案头「飞书名片描述」入口）。
//   GET  /api/bot-description → { ok, primaryLang, languages:[{lang,description}] }
//   PUT  /api/bot-description  Body `{ descriptions: { zh_cn, en_us, ... } }`
// 走开放平台自动化真改飞书应用描述（全量回写 base_info + 建版发布，名片生效）。
// 描述没有本地降级等价物：失败把结构化原因返回（no_session / session_expired 时
// 前端引导扫码重登；languages_changed 时前端刷新重填）。manager 未注册（API-only
// bot / 测试环境）→ 501。
function descriptionFailureStatus(reason: string): number {
  switch (reason) {
    case 'languages_changed':
      return 409;
    case 'invalid_descriptions':
    case 'description_required':
    case 'description_too_long':
      return 400;
    default:
      // no_session / session_expired / no_access / unsupported_brand / api_error
      return 502;
  }
}

ipcRoute('GET', '/api/bot-description', requireBoundBot(async (_req, res) => {
  if (!botDescriptionManager) return jsonRes(res, 501, { ok: false, error: 'description_not_wired' });
  const result = await botDescriptionManager.read();
  if (result.ok) {
    return jsonRes(res, 200, { ok: true, primaryLang: result.primaryLang, languages: result.languages });
  }
  jsonRes(res, descriptionFailureStatus(result.reason), { ok: false, error: result.reason, message: result.message });
}));

ipcRoute('PUT', '/api/bot-description', requireBoundBot(async (req, res) => {
  if (!botDescriptionManager) return jsonRes(res, 501, { ok: false, error: 'description_not_wired' });
  let body: unknown;
  try { body = await readJsonBody<unknown>(req, 64 * 1024); }
  catch (err) {
    if (err instanceof JsonBodyTooLargeError) return jsonRes(res, 413, { ok: false, error: 'body_too_large' });
    return jsonRes(res, 400, { ok: false, error: 'invalid_json' });
  }
  // 顶层只允许 { descriptions }，防原型污染与多余键。
  if (!hasExactSafeJsonKeys(body, ['descriptions'])) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_body' });
  }
  const normalized = normalizeBotDescriptions((body as Record<string, unknown>).descriptions);
  if (!normalized.ok) {
    return jsonRes(res, 400, { ok: false, error: normalized.reason, lang: normalized.lang });
  }
  const result = await botDescriptionManager.update(normalized.descriptions);
  if (result.ok) {
    return jsonRes(res, 200, {
      ok: true,
      primaryLang: result.primaryLang,
      descriptions: result.descriptions,
      versionId: result.versionId,
    });
  }
  jsonRes(res, descriptionFailureStatus(result.reason), { ok: false, error: result.reason, message: result.message, lang: result.lang });
}));

// Per-bot agent launch settings. Body `{ cliId, model, cliRuntime? }` where `cliId` is the
// dashboard selection key (plain adapter id or a wrapper option such as
// `ttadk-x-codex`). `replaceCliSelection: true` explicitly reapplies even the
// same key; omission preserves the locked launch shape on same-key saves.
// Changes affect the next spawned CLI session; existing
// sessions frozen on a different cliId/wrapperCli are closed immediately, so
// a later lazy resume can't resurrect the old CLI (#346 covered the restart
// path; this covers the hot-switch path).
ipcRoute('GET', '/api/bot-codex-profiles', requireBoundBot(async (_req, res) => {
  const appId = cachedLarkAppId;
  const cfg = getBot(appId).config;
  const catalog = await scanCodexProfiles({ ...cfg, backendType: cfg.backendType ?? config.daemon.backendType, codexRpcInput: cfg.codexRpcInput === true || config.codexRpcInputDefault });
  jsonRes(res, 200, { ...catalog, larkAppId: appId });
}));

ipcRoute('PUT', '/api/bot-agent', requireBoundBot(async (req, res) => {
  const larkAppId = cachedLarkAppId;
  const body = await readJsonBodyOrBadJson<{
    cliId?: unknown;
    replaceCliSelection?: unknown;
    wrapperCli?: unknown;
    model?: unknown;
    modelBackendVariant?: unknown;
    reasoningEffort?: unknown;
    codexProfile?: unknown;
    serviceTier?: unknown;
    nativeSubagentRuntime?: unknown;
    traexAutoModel?: unknown;
    codexRpcInput?: unknown;
    turnTimeoutMs?: unknown;
    cliRuntime?: unknown;
    dshRuntime?: unknown;
    dshProfile?: unknown;
    cliConfigDir?: unknown;
  }>(req, res);
  if (body === BAD_JSON) return;

  const key = typeof body.cliId === 'string' && body.cliId.trim() ? body.cliId.trim() : '';
  if (!key) return jsonRes(res, 400, { ok: false, error: 'cli_required' });
  let selected: ReturnType<typeof resolveCliSelection>;
  try {
    selected = resolveCliSelection(key);
  } catch (err: any) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_cli', message: ipcErrorText(err) });
  }
  if (body.replaceCliSelection !== undefined && typeof body.replaceCliSelection !== 'boolean') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_replace_cli_selection' });
  }
  const profilePresent = Object.hasOwn(body, 'codexProfile');
  let requestedProfile: string | undefined;
  let nextProfile: string | undefined;
  try { requestedProfile = normalizeCodexProfile(body.codexProfile); }
  catch { return jsonRes(res, 400, { ok: false, error: 'codex_profile_invalid_name' }); }
  const rpcFieldPresent = Object.prototype.hasOwnProperty.call(body, 'codexRpcInput');
  if (rpcFieldPresent && body.codexRpcInput !== null && typeof body.codexRpcInput !== 'boolean') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_codex_rpc_input' });
  }
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const autoFieldPresent = Object.prototype.hasOwnProperty.call(body, 'traexAutoModel');
  const requestedAuto = normalizeTraexAutoModelConfig(body.traexAutoModel);
  if (selected.cliId === 'traex' && requestedAuto.error) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_traex_auto_model', message: requestedAuto.error });
  }
  const modelBackendVariantFieldPresent = Object.prototype.hasOwnProperty.call(body, 'modelBackendVariant');
  let modelBackendVariant: 'standard' | 'max' | undefined;
  const supportsModelBackendVariant = isBackendVariantCliId(selected.cliId);
  if (supportsModelBackendVariant
      && modelBackendVariantFieldPresent
      && body.modelBackendVariant !== null
      && body.modelBackendVariant !== '') {
    if (body.modelBackendVariant !== 'standard' && body.modelBackendVariant !== 'max') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_model_backend_variant' });
    }
    modelBackendVariant = body.modelBackendVariant;
  }
  const reasoningEffortFieldPresent = Object.prototype.hasOwnProperty.call(body, 'reasoningEffort');
  const reasoningEffort = isCodexReasoningEffort(body.reasoningEffort) ? body.reasoningEffort : null;
  if (body.reasoningEffort !== undefined && body.reasoningEffort !== '' && reasoningEffort === null) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_reasoning_effort' });
  }
  const supportsReasoningEffort = isConfigurableReasoningCliId(selected.cliId);
  const serviceTierFieldPresent = Object.prototype.hasOwnProperty.call(body, 'serviceTier');
  const serviceTier = isCodexServiceTier(body.serviceTier) ? body.serviceTier : null;
  if (body.serviceTier !== undefined && body.serviceTier !== '' && body.serviceTier !== null && serviceTier === null) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_service_tier' });
  }
  const supportsServiceTier = isCodexServiceTierCliId(selected.cliId);
  const nativeSubagentRuntimeFieldPresent = Object.prototype.hasOwnProperty.call(body, 'nativeSubagentRuntime');
  let requestedNativeSubagentRuntime: BotConfig['nativeSubagentRuntime'];
  if (selected.cliId === 'traex' && nativeSubagentRuntimeFieldPresent && body.nativeSubagentRuntime !== null) {
    const normalized = normalizeNativeSubagentRuntimePolicy(body.nativeSubagentRuntime);
    if (!normalized.ok) {
      return jsonRes(res, 400, {
        ok: false,
        error: 'invalid_native_subagent_runtime',
        message: normalized.error,
      });
    }
    requestedNativeSubagentRuntime = normalized.value;
    const customModel = requestedNativeSubagentRuntime?.model?.mode === 'custom'
      ? requestedNativeSubagentRuntime.model.value
      : undefined;
    const customEffort = requestedNativeSubagentRuntime?.reasoningEffort?.mode === 'custom'
      ? requestedNativeSubagentRuntime.reasoningEffort.value
      : undefined;
    if (customModel && customEffort
        && !cliModelSupportsReasoningEffort('traex', customModel, customEffort)) {
      return jsonRes(res, 400, {
        ok: false,
        error: 'invalid_native_subagent_runtime',
        message: `模型 ${customModel} 不支持子代理思考强度 ${customEffort}`,
      });
    }
  }
  // Per-bot dsh / MiniMax runner timeout (`--turn-timeout-ms`). The
  // field is optional in the body, so distinguish absent (preserve) from
  // present-but-empty (clear → watchdog disabled) like reasoningEffort does.
  const supportsTurnTimeout = selected.cliId === 'dsh' || selected.cliId === 'minimax' || selected.cliId === 'atomcode' || selected.cliId === 'qodercli';
  const turnTimeoutFieldPresent = Object.prototype.hasOwnProperty.call(body, 'turnTimeoutMs');
  let nextTurnTimeoutMs: number | undefined;
  if (turnTimeoutFieldPresent && body.turnTimeoutMs !== null && body.turnTimeoutMs !== '') {
    const n = Number(body.turnTimeoutMs);
    // Positive integer within the arm-able bound; reject anything else so an
    // over-bound value can't wrap to ~1ms in the runner's setTimeout.
    if (!Number.isInteger(n) || n <= 0 || n > MAX_TURN_TIMEOUT_MS) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_turn_timeout_ms' });
    }
    nextTurnTimeoutMs = n;
  }
  // dsh-only runtime variant (official JSON-RPC runner vs dsh-tui PTY TUI).
  // Same present/absent semantics as turnTimeoutMs: absent preserves, present
  // writes/clears, non-dsh always drops.
  const supportsDshRuntime = selected.cliId === 'dsh';
  const dshRuntimeFieldPresent = Object.prototype.hasOwnProperty.call(body, 'dshRuntime');
  let nextDshRuntime: 'official' | 'tui' | undefined;
  if (dshRuntimeFieldPresent && body.dshRuntime !== null && body.dshRuntime !== '') {
    if (body.dshRuntime !== 'official' && body.dshRuntime !== 'tui') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_dsh_runtime' });
    }
    nextDshRuntime = body.dshRuntime;
  }
  // dsh-only profile name. Empty clears to dsh's default; profile names use
  // the same safe character set as the Dashboard profile-create endpoint.
  const supportsDshProfile = selected.cliId === 'dsh';
  const dshProfileFieldPresent = Object.prototype.hasOwnProperty.call(body, 'dshProfile');
  let nextDshProfile: string | undefined;
  if (supportsDshProfile && dshProfileFieldPresent && body.dshProfile !== null) {
    if (typeof body.dshProfile !== 'string') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_dsh_profile' });
    }
    const trimmed = body.dshProfile.trim();
    if (trimmed) {
      nextDshProfile = normalizeDshProfile(trimmed);
      if (!nextDshProfile) return jsonRes(res, 400, { ok: false, error: 'invalid_dsh_profile' });
    }
  }
  // Config profile dir (claude-code: CLAUDE_CONFIG_DIR). Same present/absent
  // semantics as dshProfile: present writes/clears, absent preserves (older
  // Dashboard clients), an unsupported CLI always drops it. Must already exist —
  // a typo would otherwise silently start a fresh, login-less profile.
  const supportsCliConfigDir = cliSupportsConfigDir(selected.cliId);
  const cliConfigDirFieldPresent = Object.prototype.hasOwnProperty.call(body, 'cliConfigDir');
  let nextCliConfigDir: string | undefined;
  if (cliConfigDirFieldPresent && body.cliConfigDir !== null) {
    try {
      nextCliConfigDir = normalizeCliConfigDir(body.cliConfigDir);
    } catch (err) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_cli_config_dir', message: ipcErrorText(err) });
    }
    if (nextCliConfigDir && !supportsCliConfigDir) {
      return jsonRes(res, 400, { ok: false, error: 'cli_config_dir_unsupported', message: `${selected.cliId} 不支持配置目录` });
    }
    if (nextCliConfigDir) {
      const check = validateWorkingDir(nextCliConfigDir);
      if (!check.ok) return jsonRes(res, 400, { ok: false, error: 'invalid_cli_config_dir', message: check.error });
    }
  }
  let nextRuntime: CliRuntimeConfig | undefined;
  let nextLegacyPath: string | undefined;
  let availability!: CliAvailabilityProbe;
  let availabilityWarning: string | undefined;
  let runtimeProbe: { version: string; updateProvider: string } | undefined;

  let preflight: ReturnType<typeof agentSaveProbePlan>;
  let preflightEntry: BotConfig;
  try {
    const raw = await readRawConfig(requireConfigPath());
    const index = findEntryIndex(raw, larkAppId);
    if (index < 0) return jsonRes(res, 400, { ok: false, error: 'bot_not_in_config' });
    preflightEntry = raw[index];
    preflight = agentSaveProbePlan(preflightEntry, key, body, process.env);
  } catch (err) {
    return jsonRes(res, 400, { ok: false, error: err instanceof AgentSaveProbeError ? err.code : 'invalid_cli_runtime', message: ipcErrorText(err) });
  }
  const probeResult = await probeAgentSaveAvailability(preflight);
  const probeExecutable = probeResult.availability.resolvedPath;
  const probeExecutableIdentity = probeExecutable ? catalogExecutableIdentity(probeExecutable) : undefined;
  let runtimeProbeFailure: { error: string; message?: string } | undefined;
  // An inconclusive shell probe cannot reject an rc-only executable or run
  // its bare name without that shell. The worker's launch preflight decides.
  if (Object.prototype.hasOwnProperty.call(body, 'cliRuntime') && preflight.runtime) {
    if (probeResult.availability.status === 'unavailable') {
      runtimeProbeFailure = { error: 'runtime_unavailable', message: probeResult.availability.reason };
    } else if (probeResult.availability.status === 'available') {
      try {
        const { stdout } = await promisify(execFile)(probeResult.availability.resolvedPath ?? preflight.runtime.executable,
          ['--version'], { env: preflight.env, encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 });
        const version = stdout.trim().match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/)?.[0];
        if (!version) throw new Error(`无法识别 --version 输出：${stdout.slice(0, 120)}`);
        runtimeProbe = { version, updateProvider: preflight.runtime.update?.provider ?? 'auto' };
      } catch (err) {
        runtimeProbeFailure = { error: 'runtime_version_probe_failed', message: ipcErrorText(err) };
      }
    }
  }
  // Catalog exec also belongs outside the bots.json lock; all locked consumers
  // use the same fenced probe result and executable, never a bare-name fallback.
  const preflightAuto = autoFieldPresent ? requestedAuto.config : normalizeTraexAutoModelConfig(preflightEntry.traexAutoModel).config;
  const preflightEffort = reasoningEffortFieldPresent ? reasoningEffort : preflightEntry.reasoningEffort;
  const preflightVariant = modelBackendVariantFieldPresent ? modelBackendVariant : preflightEntry.modelBackendVariant;
  const preflightNeedsCatalog = preflight.selection.cliId === 'traex'
    && (model.toLowerCase() === TRAEX_AUTO_MODEL_ID
      ? Object.values(preflightAuto?.modelSettings ?? {}).some(setting => setting.reasoningEffort || setting.modelBackendVariant)
      : !!preflightEffort && (!!preflightVariant || !cliModelSupportsReasoningEffort('traex', model, preflightEffort)));
  const preflightCatalog = preflightNeedsCatalog
    ? await detectModelCapabilitiesViaExec(probeResult.availability.resolvedPath ?? preflight.runtime?.executable ?? preflight.legacyPath ?? 'traex', preflight.env)
    : null;
  // Codex: the Dashboard offers levels from this runtime's live catalogue
  // (`codex debug models`, or TTADK's gateway catalogue), so save and worker
  // launch judge the pair against the same capabilities. Custom launchers are
  // probed through their actual command; profiles and other registered gateways
  // retain their policies.
  const preflightProfile = profilePresent
    ? requestedProfile
    : typeof preflightEntry.codexProfile === 'string' && preflightEntry.codexProfile.trim() ? preflightEntry.codexProfile : undefined;
  const customWrapperCatalog = preflight.selection.wrapperCli
    && selectionKeyForBot(preflight.selection.cliId, preflight.selection.wrapperCli) === preflight.selection.cliId
    && !preflight.runtime && !preflightEntry.readIsolation && preflightEntry.codexAuthSync !== 'isolated';
  const preflightTtadkCodex = isCodexReasoningCliId(preflight.selection.cliId) && preflightEffort
    && !preflightProfile && !isRemoteBackendType(preflightEntry.backendType ?? 'tmux')
    && isTtadkWrapper(preflight.selection.wrapperCli);
  const preflightCodexCatalog = preflightTtadkCodex
    ? await detectTtadkCodexCapabilities(preflight.selection.wrapperCli, preflight.env)
    : isCodexReasoningCliId(preflight.selection.cliId) && preflightEffort
      && (!preflight.selection.wrapperCli || customWrapperCatalog) && !preflightProfile && probeResult.availability.resolvedPath
      ? await loadCodexServiceTierCatalog({ cliBin: probeResult.availability.resolvedPath, env: preflight.env,
        wrapperCli: preflight.selection.wrapperCli, model })
      : null;
  const preflightTier = supportsServiceTier
    ? (serviceTierFieldPresent ? serviceTier ?? undefined : preflightEntry.serviceTier)
    : undefined;
  const preflightTierResult = preflightTier && preflightTier !== 'default' && (!preflight.selection.wrapperCli || customWrapperCatalog)
    ? await validateCodexServiceTier({ cliBin: probeResult.availability.resolvedPath ?? 'codex', env: preflight.env, model, serviceTier: preflightTier,
      wrapperCli: preflight.selection.wrapperCli })
    : undefined;

  return withBotTurnMutation(larkAppId, async () => {
    // Agent selection can replace every live worker generation. Close admission
    // and drain in-flight acceptance
    // before inspecting both the registry and restart source of truth. A
    // settings mutation is not an explicit abandon boundary: an unsettled
    // Codex App FIFO must survive unchanged for recovery.
    const activeBotSessions = listActiveSessions().filter(ds => ds.larkAppId === larkAppId);
    const persistedActiveBotSessions = sessionStore.listSessions().filter(session =>
      session.status === 'active'
      && (session.larkAppId === larkAppId || !session.larkAppId),
    );
    if (rejectProtectedSessionMutation(res, [
      ...activeBotSessions,
      ...persistedActiveBotSessions,
    ])) return;

    // Resolve and validate against the current disk entry before any mutation.
    let codexBrowserCleared = false;
    const r = await rmwBotEntry<{
      error?: string;
      message?: string;
      nextReasoningEffort?: typeof reasoningEffort;
      nextServiceTier?: CodexServiceTier;
      nextModelBackendVariant?: 'standard' | 'max';
      nextNativeSubagentRuntimeState?: NativeSubagentRuntimeConfigState;
      nextTraexAutoModel?: BotConfig['traexAutoModel'];
      nextCodexRpcInput?: boolean;
      remoteCleared?: RemoteRunnerModelOptions;
    }>(larkAppId, async (entry) => {
      const runtimeFieldPresent = Object.prototype.hasOwnProperty.call(body, 'cliRuntime');
      const currentSelectionKey = selectionKeyForBot(entry.cliId, entry.wrapperCli, entry.cliLaunchMode);
      const selectionChanged = body.replaceCliSelection === true || key !== currentSelectionKey;
      // Runtime edits explicitly choose a distribution (null chooses the official
      // executable). Otherwise preserve the server's locked launch configuration,
      // including wrappers that have no registered Dashboard selection key.
      selected = resolveAgentSaveSelection(entry, key, body);
      const backendError = zeroPromptBackendChangeError(entry, selected.cliId, entry.backendType, config.daemon.backendType);
      if (backendError) return { write: false, result: { error: backendError } };
      const nextTraexAutoModel = selected.cliId === 'traex'
        ? (autoFieldPresent ? requestedAuto.config : normalizeTraexAutoModelConfig(entry.traexAutoModel).config)
        : undefined;
      const nextCodexRpcInput = rpcFieldPresent
        ? typeof body.codexRpcInput === 'boolean' ? body.codexRpcInput : undefined
        : typeof entry.codexRpcInput === 'boolean' ? entry.codexRpcInput : undefined;
      if (selected.cliId === 'traex' && model.toLowerCase() === TRAEX_AUTO_MODEL_ID
        && (!nextTraexAutoModel || selected.wrapperCli || selected.cliLaunchMode)) {
        return { write: false, result: { error: 'invalid_traex_auto_model',
          message: 'Auto requires an enabled model pool and a directly managed TraeX terminal.' } };
      }
      if (runtimeFieldPresent) {
        if (body.cliRuntime !== null) {
          if (selected.cliId !== 'codex') {
            return { write: false, result: { error: 'runtime_requires_codex' } };
          }
          if (selected.wrapperCli || selected.cliLaunchMode) {
            return { write: false, result: { error: selected.wrapperCli ? 'runtime_wrapper_conflict' : 'runtime_launch_mode_conflict' } };
          }
          try {
            nextRuntime = normalizeCliRuntimeConfig(body.cliRuntime, 'cliRuntime');
          } catch (err) {
            return { write: false, result: {
              error: 'invalid_cli_runtime',
              message: ipcErrorText(err),
            } };
          }
        }
        // null explicitly means built-in runtime; both structured and legacy
        // executable overrides are cleared.
      } else if (!selectionChanged) {
        // Old dashboard clients know only `{cliId, model}`. Preserve the runtime on
        // same-agent saves so editing a model cannot silently erase new config.
        nextRuntime = entry.cliRuntime;
        nextLegacyPath = nextRuntime ? undefined : entry.cliPathOverride;
      }
      if (nextRuntime && selected.wrapperCli) return { write: false, result: { error: 'runtime_wrapper_conflict' } };
      if (nextRuntime && selected.cliLaunchMode) return { write: false, result: { error: 'runtime_launch_mode_conflict' } };
      if (selected.wrapperCli && selected.cliLaunchMode) return { write: false, result: { error: 'wrapper_launch_mode_conflict' } };
      // wrapperCli + file sandbox is supported: the wrapper runs inside the
      // sandbox (worker.ts wrapperInsideSandbox). Read isolation still
      // conflicts — a wrapper may replace the env, so CLAUDE_CONFIG_DIR /
      // CODEX_HOME cannot be proven to reach the real CLI.
      if (selected.wrapperCli && entry.readIsolation === true) {
        return { write: false, result: { error: 'wrapper_read_isolation_conflict' } };
      }
      if (selected.wrapperCli && selected.cliId === 'codex' && entry.codexAuthSync === 'isolated') {
        return { write: false, result: { error: 'wrapper_isolated_auth_conflict' } };
      }
      if (selected.cliLaunchMode && (sandboxBoolValue(entry.sandbox) || entry.readIsolation === true)) {
        return { write: false, result: { error: 'launch_mode_sandbox_conflict' } };
      }
      if (selected.cliLaunchMode && nextLegacyPath) {
        return { write: false, result: { error: 'launch_mode_path_conflict' } };
      }
      const effectivePath = nextRuntime?.executable ?? nextLegacyPath;
      if (entry.readIsolation === true && !readIsolationEnforceableFor({
        ...selected, cliPathOverride: effectivePath,
      })) {
        return { write: false, result: { error: 'read_isolation_unsupported' } };
      }
      const lockedPlan = agentSaveProbePlan(entry, key, body, process.env);
      if (lockedPlan.fingerprint !== preflight.fingerprint
        || (probeExecutable && catalogExecutableIdentity(probeExecutable) !== probeExecutableIdentity)
        || (supportsServiceTier && (serviceTierFieldPresent ? serviceTier ?? undefined : entry.serviceTier) !== preflightTier)) {
        return { write: false, result: { error: 'agent_probe_changed', message: '启动配置在检测期间已变化，请重新保存。' } };
      }
      availability = probeResult.availability;
      if (runtimeProbeFailure) return { write: false, result: runtimeProbeFailure };
      // Only definitive absence warns; a preliminary miss/timeout is unknown.
      availabilityWarning = availability.status === 'unavailable'
        ? `配置已保存，但所选 Agent 当前无法启动：${availability.reason ?? '本地启动依赖不可用'}。请先在 daemon 所在机器安装或修正 PATH / CLI 路径。`
        : undefined;
      const dshTuiAvailability = probeResult.dshTuiAvailability;
      if (dshTuiAvailability?.status === 'unavailable') {
        const tuiWarning = `配置已保存，但 dsh-tui 未安装（${dshTuiAvailability.reason ?? 'dsh-tui 二进制不在 PATH'}）。请在 daemon 所在机器安装 @deepseek-harness-tui/dsh-tui。`;
        availabilityWarning = availabilityWarning ? `${availabilityWarning} ${tuiWarning}` : tuiWarning;
      }
      if (model.toLowerCase() === TRAEX_AUTO_MODEL_ID && nextTraexAutoModel?.modelSettings) {
        const settingsEntries = Object.entries(nextTraexAutoModel.modelSettings)
          .filter(([, settings]) => settings.reasoningEffort || settings.modelBackendVariant);
        const catalog = preflightCatalog;
        for (const [modelId, settings] of settingsEntries) {
          const capability = catalog?.find(item => item.slug.toLowerCase() === modelId.toLowerCase());
          const variant = capability?.contextVariants?.find(item => item.id === settings.modelBackendVariant);
          if (settings.modelBackendVariant && capability && !variant) {
            return { write: false, result: { error: 'invalid_traex_auto_model',
              message: `${modelId} 不支持所选上下文档位 ${settings.modelBackendVariant}` } };
          }
          const efforts = variant?.reasoningEfforts ?? capability?.reasoningEfforts;
          if (settings.reasoningEffort && (efforts
            ? !efforts.includes(settings.reasoningEffort)
            : !cliModelSupportsReasoningEffort('traex', modelId, settings.reasoningEffort))) {
            return { write: false, result: { error: 'invalid_traex_auto_model',
              message: `${modelId} 不支持所选思考强度 ${settings.reasoningEffort}` } };
          }
          if (nextTraexAutoModel.preflightLoadCheck === true && settings.reasoningEffort) {
            const requiredEffort = strongestTraexPreflightReasoningEffort(modelId, efforts);
            if (requiredEffort && settings.reasoningEffort !== requiredEffort) {
              return { write: false, result: { error: 'invalid_traex_auto_model',
                message: `${modelId} 启用负载预检时必须使用自身最高思考强度 ${requiredEffort}` } };
            }
          }
        }
      }
      const effectiveServiceTier = supportsServiceTier
        ? (serviceTierFieldPresent ? serviceTier ?? undefined : entry.serviceTier)
        : undefined;
      nextProfile = profilePresent ? requestedProfile : entry.codexProfile;
      if (nextProfile && effectiveServiceTier && effectiveServiceTier !== 'default') {
        return { write: false, result: { error: 'codex_profile_unsupported_service_tier' } };
      }
      if (effectiveServiceTier && effectiveServiceTier !== 'default') {
        // The preflight catalogue uses the same saved launcher and environment.
        if (selected.wrapperCli && !customWrapperCatalog) return { write: false, result: { error: 'service_tier_catalog_unavailable' } };
        const tierCheck = preflightTierResult ?? { ok: false as const, error: 'catalog_unavailable' as const };
        if (!tierCheck.ok) {
          return { write: false, result: {
            error: `service_tier_${tierCheck.error}`,
          } };
        }
      }

      if (nextProfile) {
        try {
          await validateCodexProfile({ ...entry, ...selected, cliRuntime: nextRuntime, cliPathOverride: effectivePath, serviceTier: effectiveServiceTier, backendType: entry.backendType ?? config.daemon.backendType, codexRpcInput: entry.codexRpcInput === true || config.codexRpcInputDefault }, nextProfile);
        } catch (error) {
          return { write: false, result: { error: `codex_profile_${error instanceof CodexProfileError ? error.code : 'scan_failed'}` } };
        }
      }

      const storedModelBackendVariant = entry.modelBackendVariant === 'standard' || entry.modelBackendVariant === 'max'
        ? entry.modelBackendVariant
        : undefined;
      const entryUsesBackendVariantCli = isBackendVariantCliId(entry.cliId);
      let nextModelBackendVariant = supportsModelBackendVariant
        ? (modelBackendVariantFieldPresent
          ? modelBackendVariant
          : entryUsesBackendVariantCli ? storedModelBackendVariant : undefined)
        : undefined;
      let nextReasoningEffort = supportsReasoningEffort
        ? (reasoningEffortFieldPresent ? reasoningEffort ?? undefined : entry.reasoningEffort)
        : undefined;
      let fixedTraexEfforts: string[] | undefined;
      if (selected.cliId === 'traex' && model.toLowerCase() !== TRAEX_AUTO_MODEL_ID && nextReasoningEffort
        && (nextModelBackendVariant || !cliModelSupportsReasoningEffort('traex', model, nextReasoningEffort))) {
        const capabilities = preflightCatalog;
        const capability = capabilities?.find(item => item.slug.toLowerCase() === model.toLowerCase());
        fixedTraexEfforts = capability?.contextVariants?.find(item => item.id === nextModelBackendVariant)?.reasoningEfforts
          ?? capability?.reasoningEfforts;
      }
      const effortModels = selected.cliId === 'traex' && model.toLowerCase() === TRAEX_AUTO_MODEL_ID
        ? nextTraexAutoModel!.models : [model || undefined];
      // Re-saving the bot's own launch unchanged (the Agent form always sends
      // the effort) is judged by the keep-rule config load applied to it, so a
      // catalogue that is briefly unreachable cannot turn a save into a reject.
      // Only while nothing that picks the catalogue changed (CLI, wrapper,
      // runtime, profile) and the catalogue read for this save has no word on
      // the model: an explicit answer is judged as it stands.
      const entryRuntimePath = (entry.cliRuntime as { executable?: string } | undefined)?.executable
        ?? (typeof entry.cliPathOverride === 'string' && entry.cliPathOverride ? entry.cliPathOverride : undefined);
      const entryWrapperCli = typeof entry.wrapperCli === 'string' && entry.wrapperCli.trim() ? entry.wrapperCli : undefined;
      const isCustomCodexLauncher = selected.cliId === 'codex'
        && Boolean(selected.wrapperCli)
        && selectionKeyForBot(selected.cliId, selected.wrapperCli) === selected.cliId;
      const hadCustomCodexLauncher = entry.cliId === 'codex'
        && Boolean(entryWrapperCli)
        && selectionKeyForBot(entry.cliId, entryWrapperCli) === entry.cliId;
      const effortCatalog = nextProfile ? null : preflightCodexCatalog;
      const catalogUnconfirmed = !catalogReasoningEffortsForModel(model, effortCatalog);
      const savedPairUnchanged = selected.cliId === entry.cliId
        && (selected.wrapperCli ?? undefined) === entryWrapperCli
        && (effectivePath || undefined) === entryRuntimePath
        && (nextProfile || undefined) === (typeof entry.codexProfile === 'string' && entry.codexProfile ? entry.codexProfile : undefined)
        && (model || undefined) === (typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : undefined)
        && nextReasoningEffort === entry.reasoningEffort
        && catalogUnconfirmed;
      // Editing an existing custom Codex launcher (or its model) without changing
      // the already-saved reasoning effort must not deadlock when the launcher
      // probe is temporarily unreachable: keep the saved effort with a warning
      // while the worker launch gate (requireCatalog: true) still enforces it.
      const keepSavedEffortOnCustomLauncherEdit = isCustomCodexLauncher
        && hadCustomCodexLauncher
        && (effectivePath || undefined) === entryRuntimePath
        && (nextProfile || undefined) === (typeof entry.codexProfile === 'string' && entry.codexProfile ? entry.codexProfile : undefined)
        && Boolean(nextReasoningEffort)
        && nextReasoningEffort === entry.reasoningEffort
        && catalogUnconfirmed;
      const keepUnconfirmedEffort = savedPairUnchanged || keepSavedEffortOnCustomLauncherEdit;
      // The live-catalogue confirmation gate is Codex-only: the launcher model
      // probe and capabilityStatus exist only for Codex-compatible launchers.
      // Other configurable-reasoning CLIs with a custom launcher keep their
      // existing static-table validation below (review #4033 P2-2).
      if (isCustomCodexLauncher && nextReasoningEffort && catalogUnconfirmed && !keepUnconfirmedEffort) {
        return { write: false, result: { error: 'reasoning_capabilities_unconfirmed' } };
      }
      if (isCustomCodexLauncher && keepUnconfirmedEffort && nextReasoningEffort) {
        // This covers both the unchanged re-save and an edited launcher/model
        // whose saved effort is unchanged: only the effort is carried over, and
        // the worker launch gate still drops it when the catalogue cannot vouch.
        // Without a configured effort there is nothing to retain, so no warning.
        availabilityWarning ||= '启动器模型能力暂未确认，已保存的思考强度暂予保留；实际启动只会传递启动器确认支持的思考强度。';
      }
      if (nextReasoningEffort && effortModels.some(candidate =>
        !(model.toLowerCase() === TRAEX_AUTO_MODEL_ID && candidate && nextTraexAutoModel?.modelSettings && Object.prototype.hasOwnProperty.call(nextTraexAutoModel.modelSettings, candidate)) &&
        !(fixedTraexEfforts ? fixedTraexEfforts.includes(nextReasoningEffort)
          : keepUnconfirmedEffort ? cliModelMayKeepReasoningEffort(selected.cliId, candidate, nextReasoningEffort)
          : cliModelSupportsReasoningEffort(selected.cliId, candidate, nextReasoningEffort, effortCatalog)))) {
        return { write: false, result: { error: 'reasoning_effort_not_supported_by_model' } };
      }
      const remoteCleared = selected.cliId === 'remote-runner'
        ? unsupportedRemoteRunnerModelOptions(model || undefined, {
            modelBackendVariant: nextModelBackendVariant,
            reasoningEffort: nextReasoningEffort,
          })
        : {};
      if (remoteCleared.modelBackendVariant && modelBackendVariantFieldPresent) {
        return { write: false, result: { error: 'model_backend_variant_not_supported_by_model' } };
      }
      if (remoteCleared.reasoningEffort && reasoningEffortFieldPresent && reasoningEffort) {
        return { write: false, result: { error: 'reasoning_effort_not_supported_by_model' } };
      }
      if (remoteCleared.modelBackendVariant) nextModelBackendVariant = undefined;
      if (remoteCleared.reasoningEffort) nextReasoningEffort = undefined;
      const nextServiceTier = supportsServiceTier
        ? (serviceTierFieldPresent ? serviceTier ?? undefined : entry.serviceTier)
        : undefined;
      if (nextProfile) entry.codexProfile = nextProfile;
      else delete entry.codexProfile;
      entry.cliId = selected.cliId;
      if (selected.cliId !== 'codex-app' && entry.codexBrowser !== undefined) {
        delete entry.codexBrowser;
        codexBrowserCleared = true;
      }
      if (selected.wrapperCli) entry.wrapperCli = selected.wrapperCli;
      else delete entry.wrapperCli;
      if (selected.cliLaunchMode) entry.cliLaunchMode = selected.cliLaunchMode;
      else delete entry.cliLaunchMode;
      if (nextRuntime) {
        entry.cliRuntime = nextRuntime;
        // Downgrade shadow: older BotMux versions ignore cliRuntime but retain
        // cliPathOverride, so a rollback still launches this distribution.
        entry.cliPathOverride = nextRuntime.executable;
      } else if (nextLegacyPath) {
        entry.cliPathOverride = nextLegacyPath;
        delete entry.cliRuntime;
      } else {
        delete entry.cliRuntime;
        delete entry.cliPathOverride;
      }
      if (model) {
        // R22/R23：Dashboard Agent 配置直写 entry.model 不经 applyConfigField，
        // 这里在 RMW callback 内按新 CLI 形态过统一 Claude 写入策略
        // （customModelsOnly 名单或 settings replace 名单）。
        // R30：cliConfigDir 在本回调下方（约 14498）才写入 entry，但同一请求
        // 切换配置根 + 模型时，授权必须按「最终目标 entry」的配置根——保留/
        // 更新/清除语义与下方落盘完全一致；否则按旧根授权会放过切到严格
        // replace 根的名单外模型（新根 B 拒绝却按旧根 A 放行并落盘 B+opus），
        // 或误拒切到 append/清除根的合法模型（Kimi R28/R29 review 6164195656）。
        // cliId/wrapperCli/cliLaunchMode 已在上方先行写入 entry，policyKey 取
        // entry 的新形态；仅 cliConfigDir 用目标值构造策略视图。
        const targetCliConfigDir = !supportsCliConfigDir
          ? undefined
          : cliConfigDirFieldPresent
            ? nextCliConfigDir
            : entry.cliConfigDir;
        const policyEntry = { ...entry, cliConfigDir: targetCliConfigDir } as BotConfig;
        const policyKey = selectionKeyForBot(policyEntry.cliId, policyEntry.wrapperCli, policyEntry.cliLaunchMode);
        const decision = authorizeClaudeModelWrite(policyEntry, policyKey, model);
        if (!decision.allowed) {
          return { write: false, result: { error: decision.reason } };
        }
        entry.model = model;
      }
      else delete entry.model;
      if (nextTraexAutoModel) entry.traexAutoModel = nextTraexAutoModel;
      else delete entry.traexAutoModel;
      if (rpcFieldPresent) {
        if (nextCodexRpcInput === undefined) delete entry.codexRpcInput;
        else entry.codexRpcInput = nextCodexRpcInput;
      }
      if (!supportsModelBackendVariant) delete entry.modelBackendVariant;
      else if (modelBackendVariantFieldPresent) {
        if (modelBackendVariant) entry.modelBackendVariant = modelBackendVariant;
        else delete entry.modelBackendVariant;
      } else if (!entryUsesBackendVariantCli) {
        delete entry.modelBackendVariant;
      }
      if (!supportsReasoningEffort) delete entry.reasoningEffort;
      else if (reasoningEffortFieldPresent) {
        if (reasoningEffort) entry.reasoningEffort = reasoningEffort;
        else delete entry.reasoningEffort;
      }
      if (remoteCleared.modelBackendVariant) delete entry.modelBackendVariant;
      if (remoteCleared.reasoningEffort) delete entry.reasoningEffort;
      if (!supportsServiceTier) delete entry.serviceTier;
      else if (serviceTierFieldPresent) {
        if (serviceTier) entry.serviceTier = serviceTier;
        else delete entry.serviceTier;
      }
      let nextNativeSubagentRuntimeState: NativeSubagentRuntimeConfigState;
      if (selected.cliId !== 'traex') {
        delete entry.nativeSubagentRuntime;
        nextNativeSubagentRuntimeState = { status: 'absent' };
      } else if (nativeSubagentRuntimeFieldPresent) {
        if (requestedNativeSubagentRuntime) entry.nativeSubagentRuntime = requestedNativeSubagentRuntime;
        else delete entry.nativeSubagentRuntime;
        nextNativeSubagentRuntimeState = requestedNativeSubagentRuntime
          ? { status: 'valid', policy: requestedNativeSubagentRuntime }
          : { status: 'absent' };
      } else {
        const normalized = normalizeNativeSubagentRuntimePolicy(entry.nativeSubagentRuntime);
        nextNativeSubagentRuntimeState = !normalized.ok
          ? { status: 'invalid' }
          : normalized.value
            ? { status: 'valid', policy: normalized.value }
            : { status: 'absent' };
      }
      // Runner timeout: unsupported CLIs always drop it; dsh / MiniMax write
      // or clear an explicit field, while absence preserves the current value.
      if (!supportsTurnTimeout) delete entry.turnTimeoutMs;
      else if (turnTimeoutFieldPresent) {
        if (nextTurnTimeoutMs !== undefined) entry.turnTimeoutMs = nextTurnTimeoutMs;
        else delete entry.turnTimeoutMs;
      }
      // dsh-only runtime variant: same present/absent semantics as turnTimeoutMs.
      if (!supportsDshRuntime) delete entry.dshRuntime;
      else if (dshRuntimeFieldPresent) {
        if (nextDshRuntime !== undefined) entry.dshRuntime = nextDshRuntime;
        else delete entry.dshRuntime;
      }
      // dsh-only profile: non-dsh always drops it; on dsh, presence controls
      // write/clear while absence preserves older Dashboard clients' value.
      if (!supportsDshProfile) delete entry.dshProfile;
      else if (dshProfileFieldPresent) {
        if (nextDshProfile !== undefined) entry.dshProfile = nextDshProfile;
        else delete entry.dshProfile;
      }
      if (!supportsCliConfigDir) delete entry.cliConfigDir;
      else if (cliConfigDirFieldPresent) {
        if (nextCliConfigDir !== undefined) entry.cliConfigDir = nextCliConfigDir;
        else delete entry.cliConfigDir;
      }
      // 远端 CLI（riff / mojo）→ backendType 自动设为同名后端（否则 spawn 走 pty 后端，
      // 而它们的 resolvedBin 是空串）。mojo 加入后这里必须按「是否远端」判断，不能再
      // 硬编码 riff。
      if (isRemoteCliId(selected.cliId)) {
        entry.backendType = selected.cliId as typeof entry.backendType;
      } else if (entry.backendType && isRemoteBackendType(entry.backendType)) {
        // 从远端 CLI 切回其它 CLI：清掉这个自动配对的 backend override，回落 daemon
        // 默认后端——否则新 CLI 会跑在远端 Backend 上（PTY 分块输入被当成一串远端
        // turn）。手动的 pty/tmux/herdr/zellij override 不受影响（它们不是远端后端）。
        delete entry.backendType;
      }
      return { write: true, result: { nextReasoningEffort, nextServiceTier, nextModelBackendVariant, nextNativeSubagentRuntimeState, nextTraexAutoModel, nextCodexRpcInput, remoteCleared } };
    });
    if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
    if (r.result.error) {
      if (r.result.error === 'agent_probe_changed') return jsonRes(res, 409, { ok: false, error: r.result.error, message: r.result.message });
      if (r.result.error === 'launch_mode_sandbox_conflict') {
        return jsonRes(res, 400, {
          ok: false,
          error: r.result.error,
          message: 'Forge x TraeX 暂不支持文件沙盒，请先关闭 sandbox 后再切换。',
        });
      }
      return jsonRes(res, 400, {
        ok: false,
        error: r.result.error,
        message: r.result.message ?? (r.result.error === 'reasoning_effort_not_supported_by_model'
          ? `模型 ${model || '（Agent 默认模型）'} 不支持当前思考强度`
          : r.result.error === 'model_backend_variant_not_supported_by_model'
            ? `模型 ${model || '（Agent 默认模型）'} 不支持所选后端档位`
            : r.result.error),
      });
    }

    const bot = getBot(larkAppId);
    bot.config.codexProfile = nextProfile;
    bot.config.cliId = selected.cliId;
    bot.config.cliRuntime = nextRuntime;
    bot.config.cliPathOverride = nextRuntime?.executable ?? nextLegacyPath;
    if (selected.wrapperCli) bot.config.wrapperCli = selected.wrapperCli;
    else bot.config.wrapperCli = undefined;
    bot.config.cliLaunchMode = selected.cliLaunchMode;
    bot.config.model = model || undefined;
    bot.config.traexAutoModel = r.result.nextTraexAutoModel;
    bot.config.codexRpcInput = r.result.nextCodexRpcInput;
    bot.config.modelBackendVariant = supportsModelBackendVariant
      ? r.result.nextModelBackendVariant
      : undefined;
    if (!supportsReasoningEffort) bot.config.reasoningEffort = undefined;
    else bot.config.reasoningEffort = r.result.nextReasoningEffort ?? undefined;
    if (!supportsServiceTier) bot.config.serviceTier = undefined;
    else bot.config.serviceTier = r.result.nextServiceTier ?? undefined;
    updateBotNativeSubagentRuntime(
      larkAppId,
      r.result.nextNativeSubagentRuntimeState ?? { status: 'absent' },
    );
    // Mirror the entry write: unsupported CLIs clear it; supported runners
    // take an explicit field or preserve the existing value when absent.
    if (!supportsTurnTimeout) bot.config.turnTimeoutMs = undefined;
    else if (turnTimeoutFieldPresent) bot.config.turnTimeoutMs = nextTurnTimeoutMs;
    // dsh-only runtime variant: same mirror semantics as turnTimeoutMs.
    if (!supportsDshRuntime) bot.config.dshRuntime = undefined;
    else if (dshRuntimeFieldPresent) bot.config.dshRuntime = nextDshRuntime;
    if (!supportsDshProfile) bot.config.dshProfile = undefined;
    else if (dshProfileFieldPresent) bot.config.dshProfile = nextDshProfile;
    // Live sessions keep their frozen profile (Session.cliConfigDir); only new
    // sessions pick this up, so a profile change never closes running sessions.
    if (!supportsCliConfigDir) bot.config.cliConfigDir = undefined;
    else if (cliConfigDirFieldPresent) bot.config.cliConfigDir = nextCliConfigDir;
    if (codexBrowserCleared) bot.config.codexBrowser = undefined;
    if (isRemoteCliId(selected.cliId)) {
      bot.config.backendType = selected.cliId as typeof bot.config.backendType;
    } else if (bot.config.backendType && isRemoteBackendType(bot.config.backendType)) {
      bot.config.backendType = undefined;
    }
    if (selected.cliId === 'claude-code') {
      try {
        (await import('./worker-pool.js')).ensureCliEnv?.(
          'claude-code',
          bot.config.cliPathOverride,
          { configDir: bot.config.cliConfigDir },
        );
      } catch { /* best-effort */ }
    }

    // 热切后立刻清掉本 bot 名下失配的存量会话——否则它们冻结的旧 CLI 会被下一条
    // 消息 lazy resume 复活，要等下次 daemon 重启才被 restore 守卫清理。
    const closedMismatchedSessions = await closeCliMismatchedSessionsForBot(larkAppId);

    const selectionKey = selectionKeyForBot(selected.cliId, selected.wrapperCli, selected.cliLaunchMode);
    jsonRes(res, 200, {
      ok: true,
      cliId: selected.cliId,
      cliRuntime: nextRuntime ?? null,
      cliPathOverride: nextRuntime ? null : nextLegacyPath ?? null,
      wrapperCli: selected.wrapperCli ?? null,
      cliLaunchMode: selected.cliLaunchMode ?? null,
      model: model || null,
      modelBackendVariant: supportsModelBackendVariant ? bot.config.modelBackendVariant ?? null : null,
      reasoningEffort: supportsReasoningEffort ? bot.config.reasoningEffort ?? null : null,
      ...(formatClearedRemoteRunnerOptions(r.result.remoteCleared) ? { cleared: r.result.remoteCleared } : {}),
      codexProfile: bot.config.codexProfile ?? null,
      serviceTier: supportsServiceTier ? bot.config.serviceTier ?? null : null,
      nativeSubagentRuntime: bot.config.nativeSubagentRuntime ?? null,
      traexAutoModel: bot.config.traexAutoModel ?? null,
      codexRpcInput: bot.config.codexRpcInput ?? null,
      codexRpcInputDefault: config.codexRpcInputDefault,
      codexRpcInputEffective: resolveBotCodexRpcInput(bot.config, config.codexRpcInputDefault),
      turnTimeoutMs: supportsTurnTimeout ? bot.config.turnTimeoutMs ?? null : null,
      dshRuntime: supportsDshRuntime ? bot.config.dshRuntime ?? null : null,
      dshProfile: supportsDshProfile ? bot.config.dshProfile ?? null : null,
      cliConfigDir: supportsCliConfigDir ? bot.config.cliConfigDir ?? null : null,
      selectionKey,
      // Number kept for compatibility with an older dashboard bundle; the residual
      // count rides alongside so a hot CLI switch cannot silently strand a remote
      // session behind a plain "closed N". (mojo/riff sessions live off-box, so a
      // local row can close while the remote one survives.)
      closedMismatchedSessions: closedMismatchedSessions.closed,
      closedMismatchedResidual: closedMismatchedSessions.residual,
      closedMismatchedFailed: closedMismatchedSessions.failed,
      // Report isolation capabilities for the saved launch shape. Conflicts are
      // rejected above; retain the legacy cleared flag for older clients.
      readIsolation: bot.config.readIsolation === true,
      readIsolationSupported: readIsolationEnforceableFor(bot.config),
      // The summary must follow the just-saved CLI/backend pairing without a full page reload.
      localSandboxApplies: localSandboxApplies(
        resolvePairedBackendId(bot.config.cliId, bot.config.backendType, config.daemon.backendType) ?? 'pty',
        bot.config.mojo,
      ),
      effectiveSandboxMode: effectiveBotSandboxMode(bot.config),
      sandboxEnvForce: dashboardSandboxEnvForce(),
      readIsolationCleared: false,
      codexBrowserCleared,
      agentAvailable: availability.available,
      availabilityWarning,
      requiredCommand: availability.command,
      runtimeProbe,
    });
  });
}));

// ─── 会话群标签授权（feed-group OAuth，Dashboard 一站式流程）────────────────
// POST /api/oauth-callback {url} — dashboard 的 /oauth/callback 接收页把回调
// URL 广播给各 daemon；state 在本进程 pendingLogins 里的那个完成 code→token
// 交换，其它 daemon 返回 matched:false 让 dashboard 继续尝试下一个。
ipcRoute('POST', '/api/oauth-callback', async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ url?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (typeof body.url !== 'string' || !body.url.trim()) {
    return jsonRes(res, 400, { ok: false, error: 'url_required' });
  }
  const result = await tryHandleCallbackUrl(body.url.trim());
  if (!result) return jsonRes(res, 200, { ok: false, matched: false, message: 'not a callback url' });
  jsonRes(res, 200, {
    ok: result.ok, matched: result.matched, message: result.message,
    ...(result.warning ? { warning: result.warning } : {}),
  });
});

// POST /api/session-group-tag-auth — 生成带 feed-group scope 的授权链接。
// pending state 由 generateAuthUrl 落盘（~/.botmux/data/oauth-pending/），回调既可
// 经本进程 /api/oauth-callback、也可经 dashboard 的 /api/feed-groups/oauth-callback
// 跨进程完成换 token（远程浏览器粘贴兜底正依赖这条跨进程路径）。
ipcRoute('POST', '/api/session-group-tag-auth', requireBoundBot(async (_req, res) => {
  try {
    const cfg = getBot(cachedLarkAppId).config;
    const { authUrl } = generateAuthUrl(
      cfg.larkAppId,
      cfg.larkAppSecret,
      normalizeBrand(cfg.brand),
      FEED_GROUP_OAUTH_SCOPES,
      // 标签是 owner 自己的收件箱侧边栏，这次授权只可能是他本人的。
      // 从注册表派生 owner，`ownerOpenId` 只作兜底：那个原始字段实际部署里几乎
      // 没人填，缺了它 pending 记录就没有归属，回调时也就没法校验「链接是不是
      // 被转给别人点了」——命令路径有这道校验，Dashboard 这条不该没有。
      getOwnerOpenId(cfg.larkAppId) ?? cfg.ownerOpenId,
      cfg.openApiBaseUrl,
    );
    jsonRes(res, 200, { ok: true, authUrl });
  } catch (e: any) {
    jsonRes(res, 500, { ok: false, error: e?.message ?? String(e) });
  }
}));

// GET /api/session-group-tag-status — 标签授权状态（Dashboard 徽标）+ 标签名。
// tagName = 用户配置的自定义名（没配就是空串）；defaultTagName = 留空时实际生效的
// 默认名「<bot 显示名>会话」，Dashboard 拿它做输入框 placeholder。
ipcRoute('GET', '/api/entry-agent-stats', requireBoundBot(async (_req, res) => {
  try {
    jsonRes(res, 200, { rows: sessionStore.readEntryAgentStats(cachedLarkAppId) });
  } catch (error) {
    logger.warn(`Cannot read entry Agent statistics for ${cachedLarkAppId}: ${String(error)}`);
    jsonRes(res, 503, { ok: false, error: 'entry_agent_stats_unavailable' });
  }
}));

ipcRoute('GET', '/api/feishu-mention-agent', requireBoundBot(async (_req, res) => {
  const agent = getBot(cachedLarkAppId).config.feishuMentionAgent;
  jsonRes(res, 200, { ok: true, agent: agent ?? null, ...(getBot(cachedLarkAppId).config.agentAliases ? { aliases: getBot(cachedLarkAppId).config.agentAliases } : {}) });
}));

ipcRoute('PUT', '/api/feishu-mention-agent', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ agent?: unknown; aliases?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_entry_agent' });
  }
  const bot = getBot(cachedLarkAppId);
  if (!Object.hasOwn(body, 'agent') && !Object.hasOwn(body, 'aliases')) {
    return jsonRes(res, 200, { ok: true, agent: bot.config.feishuMentionAgent ?? null });
  }
  let aliases: ReturnType<typeof parseAgentAliases>;
  let agent: EntryAgent | undefined;
  try {
    aliases = parseAgentAliases(body.aliases);
    for (const { alias, agentId } of aliases ?? []) {
      const cmd = '/agent_' + alias;
      if (reservedCommandKind(cmd, resolvePassthroughCommands(cachedLarkAppId))
        || bot.config.commandTriggers?.commands.some(item => item.cmd === cmd && item.prompt)) throw new Error('Command already in use: ' + cmd);
      if (!bot.config.agentAliases?.some(old => old.agentId === agentId)) {
        assertEntryAgentBackend(bot.config, resolveEntryAgent({ kind: 'template', agentId }).cliId);
      }
    }
    agent = parseEntryAgent(body.agent);
    if (agent) {
      // Weighted-aware validation: every candidate's template/effort/config dir.
      validateEntryAgent(agent);
      // Preserve the save-time backend/prompt-policy compatibility check for
      // every selectable choice (the runtime assert remains the later guard).
      const backendChoices = agent.kind === 'weighted'
        ? [...agent.candidates, ...(agent.groups ?? []).flatMap(group => group.candidates)].map(candidate => candidate.agent)
        : [agent];
      for (const choice of backendChoices) {
        assertEntryAgentBackend(bot.config, resolveEntryAgent(choice).cliId);
      }
    }
  } catch (error) {
    return jsonRes(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid_entry_agent' });
  }
  try {
    const saved = await rmwBotEntry(cachedLarkAppId, entry => {
      if (Object.hasOwn(body, 'agent')) {
        if (agent) entry.feishuMentionAgent = agent;
        else delete entry.feishuMentionAgent;
      }
      if (Object.hasOwn(body, 'aliases')) {
        if (aliases) entry.agentAliases = aliases;
        else delete entry.agentAliases;
      }
      return { write: true, result: { agent: parseEntryAgent(entry.feishuMentionAgent), aliases: parseAgentAliases(entry.agentAliases) } };
    });
    if (!saved.ok) return jsonRes(res, 400, { ok: false, error: saved.reason });
    bot.config.feishuMentionAgent = saved.result.agent;
    bot.config.agentAliases = saved.result.aliases;
    jsonRes(res, 200, { ok: true, agent: saved.result.agent ?? null, ...(saved.result.aliases ? { aliases: saved.result.aliases } : {}) });
  } catch (error) {
    jsonRes(res, 500, { ok: false, error: error instanceof Error ? error.message : 'save_failed' });
  }
}));

/** Read the per-bot group naming policy; absence retains the existing AI-summary default. */
ipcRoute('GET', '/api/session-group-naming-config', requireBoundBot(async (_req, res) => {
  const naming = getBot(cachedLarkAppId).config.sessionGroup?.naming;
  jsonRes(res, 200, { ok: true, mode: naming?.mode ?? 'ai-summary', model: naming?.model ?? '' });
}));

/** Persist a validated naming mode/model while retaining unrelated session-group settings. */
ipcRoute('PUT', '/api/session-group-naming-config', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ mode?: unknown; model?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (!body || Array.isArray(body) || typeof body.mode !== 'string' || !['ai-summary', 'session-title', 'truncate'].includes(body.mode)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_mode' });
  }
  const mode = body.mode as 'ai-summary' | 'session-title' | 'truncate';
  if (body.model !== undefined && (typeof body.model !== 'string' || body.model.length > 200 || /[\u0000-\u001f]/.test(body.model))) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_model' });
  }
  try {
    const bot = getBot(cachedLarkAppId);
    const result = await rmwBotEntry(cachedLarkAppId, entry => {
      const group = (entry.sessionGroup ?? {}) as import('../bot-registry.js').SessionGroupConfig;
      const naming = { ...group.naming, mode };
      if (typeof body.model === 'string') {
        if (body.model.trim()) naming.model = body.model.trim();
        else delete naming.model;
      }
      entry.sessionGroup = { ...group, naming };
      return { write: true, result: naming };
    });
    if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.reason });
    bot.config.sessionGroup = { ...bot.config.sessionGroup, naming: result.result };
    jsonRes(res, 200, { ok: true, mode: result.result.mode, model: result.result.model ?? '' });
  } catch (error: unknown) {
    jsonRes(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}));

ipcRoute('GET', '/api/session-group-tag-status', requireBoundBot(async (_req, res) => {
  try {
    const cfg = getBot(cachedLarkAppId).config;
    // 同上：token 按人存，owner 解析不出来就是拿空 key 去查，徽标会对一个刚
    // 授权完的人显示「未授权」。
    const status = getFeedGroupAuthStatus(
      cfg.larkAppId, normalizeBrand(cfg.brand), getOwnerOpenId(cfg.larkAppId) ?? cfg.ownerOpenId,
    );
    jsonRes(res, 200, {
      ok: true,
      ...status,
      tagMode: cfg.sessionGroup?.tag?.mode ?? 'feed-group',
      tagName: cfg.sessionGroup?.tag?.name ?? '',
      closedTagName: cfg.sessionGroup?.tag?.closedName ?? '',
      defaultTagName: defaultSessionTagName(cachedLarkAppId),
    });
  } catch (e: any) {
    jsonRes(res, 500, { ok: false, error: e?.message ?? String(e) });
  }
}));

// PUT /api/session-group-tag-config — 会话群标签模式 + 标签名（Dashboard 的
// 「会话群标签」区块，PR review：授权行必须与实际 tagMode 一致）。
// Body `{ mode?, name?, closedName? }`，字段均可单独提交（Dashboard 下拉只发 mode、输入框只发
// name），但至少要带一个：
//   mode: 'feed-group'（默认，个人侧边栏分组，需一次 OAuth，任何租户可用）|
//         'chat-tag'（应用租户身份，无需用户授权，但飞书尚未开放该能力，权限
//         目录里搜不到该 scope）| 'off'
//   name: 自定义标签名；trim 后为空 = 删掉该字段回默认名「<bot 显示名>会话」。
//         超长按码点保守截断（clampSessionTagName），存进去的就是实际生效的。
//   closedName: /close 后的个人消息分组名；留空 = 禁用关闭后切换。
// 写 bots.json 的 sessionGroup.tag 并热更内存注册表，与 /botconfig 同一持久化通道。
ipcRoute('PUT', '/api/session-group-tag-config', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ mode?: unknown; name?: unknown; closedName?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const hasMode = body.mode !== undefined && body.mode !== null;
  const hasName = body.name !== undefined && body.name !== null;
  const hasClosedName = Object.hasOwn(body, 'closedName');
  const mode = body.mode === 'chat-tag' || body.mode === 'feed-group' || body.mode === 'off'
    ? body.mode : undefined;
  if (hasMode && !mode) return jsonRes(res, 400, { ok: false, error: 'invalid_mode' });
  if (hasName && typeof body.name !== 'string') return jsonRes(res, 400, { ok: false, error: 'invalid_name' });
  if (hasClosedName && typeof body.closedName !== 'string') return jsonRes(res, 400, { ok: false, error: 'invalid_closed_name' });
  // 一个字段都没带 → 沿用原来的 invalid_mode（老 dashboard 只发 mode，语义不变）。
  if (!hasMode && !hasName && !hasClosedName) return jsonRes(res, 400, { ok: false, error: 'invalid_mode' });
  const name = hasName ? clampSessionTagName(body.name as string) : undefined;
  const closedName = typeof body.closedName === 'string' ? clampSessionTagName(body.closedName) : undefined;
  try {
    const bot = getBot(cachedLarkAppId);
    const r = await rmwBotEntry(cachedLarkAppId, (entry: any) => {
      if (!entry.sessionGroup || typeof entry.sessionGroup !== 'object') entry.sessionGroup = {};
      if (!entry.sessionGroup.tag || typeof entry.sessionGroup.tag !== 'object') entry.sessionGroup.tag = {};
      if (mode) entry.sessionGroup.tag.mode = mode;
      if (hasName) {
        if (name) entry.sessionGroup.tag.name = name;
        else delete entry.sessionGroup.tag.name; // 留空 = 清配置回默认，bots.json 保持干净
      }
      if (hasClosedName) {
        if (closedName) entry.sessionGroup.tag.closedName = closedName;
        else delete entry.sessionGroup.tag.closedName;
      }
      return { write: true, result: mode };
    });
    if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
    const tag = { ...(bot.config.sessionGroup?.tag ?? {}) };
    if (mode) tag.mode = mode;
    if (hasName) {
      if (name) tag.name = name;
      else delete tag.name;
    }
    if (hasClosedName) {
      if (closedName) tag.closedName = closedName;
      else delete tag.closedName;
    }
    bot.config.sessionGroup = { ...(bot.config.sessionGroup ?? {}), tag };
    jsonRes(res, 200, {
      ok: true,
      tagMode: tag.mode ?? 'feed-group',
      tagName: tag.name ?? '',
      closedTagName: tag.closedName ?? '',
      defaultTagName: defaultSessionTagName(cachedLarkAppId),
    });
  } catch (e: any) {
    jsonRes(res, 500, { ok: false, error: e?.message ?? String(e) });
  }
}));

// Per-bot 私聊单聊模式 p2pMode。Body `{ p2pMode: 'chat' | 'thread' | 'group' }`:
//   • 'chat'（默认）    → 私聊走扁平连续 chat-scope 会话
//   • 'thread'          → 显式回到每条 DM 独立 thread-scope 会话
//   • 'group'           → 每条顶层 DM 自动建专属会话群并把会话落进去
// 走 applyConfigField（与 /botconfig 同一写盘 + 热更新路径），保证一致。
botConfigPutRoute<{ p2pMode?: unknown }>('/api/bot-p2p-mode', 'p2pMode', {
  // 只有 'thread' / 'group' 有意义；其它（含 'chat'，新默认)一律清回默认，bots.json 保持干净。
  normalize: body => fieldOk(body.p2pMode === 'thread' ? 'thread' : body.p2pMode === 'group' ? 'group' : null),
  respond: value => ({ ok: true, p2pMode: value ?? 'chat' }),
});

// 只读兼容路由：Claude Code hook 注入已默认开启并移除实验开关，保留此路由避免
// 升级前已打开的 Dashboard 缓存分包或旧 API 客户端收到 404/500；不改写 bots.json。
ipcRoute('PUT', '/api/bot-envelope-injection', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson(req, res);
  if (body === BAD_JSON) return;
  jsonRes(res, 200, { ok: true, envelopeInjection: 'auto' });
}));

botConfigPutRoute('/api/bot-topic-unavailable-policy', 'topicUnavailablePolicy', {
  normalize: body => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fieldInvalid('invalid_topic_unavailable_policy');
    const value = (body as Record<string, unknown>).topicUnavailablePolicy;
    return value === 'legacy' || value === 'stop' ? fieldOk(value) : fieldInvalid('invalid_topic_unavailable_policy');
  },
  respond: () => ({ ok: true, topicUnavailablePolicy: getBot(cachedLarkAppId).config.topicUnavailablePolicy ?? 'legacy' }),
});

// Per-bot 最终回复投递方式 replyDelivery。Body `{ replyDelivery: 'transcript'|'send'|'' }`:
//   • 'transcript' → daemon 从 CLI 转写自动取本轮最后的 assistant 文本发最终回复卡，
//     模型不再被要求 botmux send；仅 claude-code 与结构化转写白名单 CLI 支持，其它
//     CLI 由 store 拒绝（400 reply_delivery_unsupported）。落盘 'transcript'
//   • 'send' → 模型必须自己 botmux send。落盘 'send'
//   • ''/其它 → 删 key，回到该 CLI 的缺省（doubao 缺省 transcript，其余缺省 send）
// 走 applyConfigField（与 /botconfig 同一写盘 + 热更新路径）：逐轮信封下一轮生效，
// 系统提示部分要 /restart 才换新值。响应里的 replyDelivery 是写入后的**生效值**。
ipcRoute('POST', '/api/session-prompt-injection', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ mode?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (body?.mode !== 'none' && body?.mode !== 'default') return jsonRes(res, 400, { ok: false, error: 'invalid_prompt_injection' });
  try {
    const { updateExistingSessionPromptInjection } = await import('./worker-pool.js');
    jsonRes(res, 200, await updateExistingSessionPromptInjection(cachedLarkAppId, body.mode));
  } catch (error) { jsonRes(res, 503, { ok: false, error: ipcErrorText(error) }); }
}));

ipcRoute('GET', '/api/session-prompt-injection', requireBoundBot(async (_req, res) => {
  try {
    const { existingSessionPromptInjectionStatus } = await import('./worker-pool.js');
    jsonRes(res, 200, existingSessionPromptInjectionStatus(cachedLarkAppId));
  } catch (error) { jsonRes(res, 503, { ok: false, error: ipcErrorText(error) }); }
}));

botConfigPutRoute<{ promptInjection?: unknown }>('/api/bot-prompt-injection', 'promptInjection', {
  normalize: body => body.promptInjection === 'none' || body.promptInjection === 'default'
    ? fieldOk(body.promptInjection)
    : fieldInvalid('invalid_prompt_injection'),
  // 零注入会强制 transcript 回传：同时带回写入后的回复投递**生效值**，Dashboard 旁边的
  // 回复投递开关据此刷新，不用猜（Bot 也可能显式配置了 transcript）。
  respond: value => {
    let cliId: string | undefined;
    try { cliId = getBot(cachedLarkAppId).config.cliId; } catch { cliId = undefined; }
    return { ok: true, promptInjection: value, replyDelivery: effectiveReplyDelivery(cachedLarkAppId, cliId) };
  },
});

botConfigPutRoute<{ replyDelivery?: unknown }>('/api/bot-reply-delivery', 'replyDelivery', {
  normalize: body => fieldOk(body.replyDelivery === 'transcript' || body.replyDelivery === 'send' ? body.replyDelivery : null),
  respond: () => {
    let cliId: string | undefined;
    try { cliId = getBot(cachedLarkAppId).config.cliId; } catch { cliId = undefined; }
    return {
      ok: true,
      replyDelivery: effectiveReplyDelivery(cachedLarkAppId, cliId),
      replyDeliveryDefault: defaultReplyDeliveryFor(cliId),
    };
  },
});

// Per-bot 内置技能注入模式 skillInjection。Body `{ skillInjection: 'global'|'prompt'|'off'|'' }`:
//   • 'global'|'prompt'|'off' → 显式覆盖本 bot
//   • ''/其它                  → 清回机器级默认（config.json skills.builtinInjection）
// 走 applyConfigField（与 /config 同一写盘 + 热更新路径）。next-session 生效；
// 切到/离开 global 的全局盘安装受 once-cache 限，需重启 daemon 才完全生效。
botConfigPutRoute<{ skillInjection?: unknown }>('/api/bot-skill-injection', 'skillInjection', {
  normalize: body => {
    const v = body.skillInjection;
    return fieldOk(v === 'global' || v === 'prompt' || v === 'off' ? v : null);
  },
  respond: value => ({ ok: true, skillInjection: value }),
});

// Per-bot 启动命令 startupCommands。Body `{ startupCommands: string }`（原始文本，
// 逗号/换行分隔，每条可带参数如 `/effort ultracode`）：空白 → 清除（不发任何命令）。
// 走 applyConfigField（与 /botconfig 文本子卡同一写盘 + 内存热更新路径），next-session
// 生效（下个会话起按序自动发）。
botConfigPutRoute<{ startupCommands?: unknown }>('/api/bot-startup-commands', 'startupCommands', {
  normalize: (body, spec) => optionalTextField(spec, body.startupCommands),
  respond: value => ({ ok: true, startupCommands: ((value as string[] | null) ?? []).join('\n') }),
});

// Per-bot 透传 slash 命令 customPassthroughCommands。Body `{ customPassthroughCommands: string }`
// （原始文本，逗号/换行或“空格+/”分隔，名字内空格归一为连字符；空白＝清除→回仅内置白名单）。走 stringList 的
// coerceConfigValue（用字段自带 parseList，与 /botconfig 同口径）+ applyConfigField
// （写盘 + 内存热更新），immediate 生效。回包 space-joined 供输入框回填。
botConfigPutRoute<{ customPassthroughCommands?: unknown }>('/api/bot-custom-passthrough', 'customPassthroughCommands', {
  normalize: (body, spec) => optionalTextField(spec, body.customPassthroughCommands),
  respond: value => ({ ok: true, customPassthroughCommands: ((value as string[] | null) ?? []).join(' ') }),
});

// Per-bot 禁用透传 slash 命令 disabledPassthroughCommands。Body `{ disabledPassthroughCommands: string }`
// （原始文本，逗号/换行或“空格+/”分隔，名字内空格归一为连字符；空白＝清除→恢复默认）。
// 与 customPassthroughCommands 共用同一套 SLASH_COMMAND_SHAPE 归一化规则；同名时禁用优先。
botConfigPutRoute<{ disabledPassthroughCommands?: unknown }>('/api/bot-disabled-passthrough', 'disabledPassthroughCommands', {
  normalize: (body, spec) => optionalTextField(spec, body.disabledPassthroughCommands),
  respond: value => ({ ok: true, disabledPassthroughCommands: ((value as string[] | null) ?? []).join(' ') }),
});

// Per-bot daemon 命令降权名单 canTalkDaemonCommands。Body
// `{ canTalkDaemonCommands: string }`（原始文本，逗号/空格分隔；空白＝清除→回全部
// 仅管理员）。走 stringList 的 coerceConfigValue（字段自带 parseList 只认 daemon
// 命令，透传/拼错条目被滤掉）+ applyConfigField（写盘 + 内存热更新），immediate 生效。
botConfigPutRoute<{ canTalkDaemonCommands?: unknown }>('/api/bot-cantalk-daemon-commands', 'canTalkDaemonCommands', {
  normalize: (body, spec) => optionalTextField(spec, body.canTalkDaemonCommands),
  respond: value => ({ ok: true, canTalkDaemonCommands: ((value as string[] | null) ?? []).join(' ') }),
});

// Per-bot launch-shell override launchShell。Body `{ launchShell: string }`：
// 空字符串＝清除（回 $SHELL）。走 applyConfigField（与 /config launchShell 同一写盘
// + 内存热更新路径），next-session 生效（下个会话起用新 shell 启动 CLI）。
// Per-bot 裸 /rename 交给 CLI 自己起名。Body `{ bareRenamePassthrough: boolean }`；
// 缺键或非布尔一律 400。走 applyConfigField（与 /botconfig 同一写盘 + 内存热更新路径），
// 下一条 /rename 即生效；false 删 key，bots.json 保持干净。
botConfigPutRoute('/api/bot-bare-rename-passthrough', 'bareRenamePassthrough', {
  normalize: raw => {
    const value = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).bareRenamePassthrough : undefined;
    return typeof value === 'boolean' ? fieldOk(value) : fieldInvalid('invalid_bare_rename_passthrough');
  },
  respond: value => ({ ok: true, bareRenamePassthrough: value === true }),
});

botConfigPutRoute<{ launchShell?: unknown }>('/api/bot-launch-shell', 'launchShell', {
  normalize: (body, spec) => optionalTextField(spec, body.launchShell),
  respond: value => ({ ok: true, launchShell: (value as string | null) ?? '' }),
});

// 管家（决策看板）：`{ steward: {...} | null }`，校验与「等于默认不写盘」同 /config steward。
async function oncallImprovementRequest(req: IncomingMessage, res: ServerResponse, action?: string) {
  if (!isTrustedHostIpcRequest(req)) return jsonRes(res, 403, { ok: false, error: 'trusted_host_required' });
  const appId = cachedLarkAppId;
  const runtime = getOncallImprovementRuntime(appId);
  if (!runtime) return jsonRes(res, 404, { ok: false, error: 'feature_unavailable' });
  const owner = getStrictOwnerOpenId(appId);
  if (!owner) return jsonRes(res, 403, { ok: false, error: 'owner_unresolved' });
  const union = req.headers['x-botmux-oncall-owner-union'];
  const rawProof = req.headers['x-botmux-oncall-browser-proof'];
  const proof = typeof rawProof === 'string' && /^[a-f0-9]{64}$/.test(rawProof) ? rawProof : undefined;
  if (action === 'pair' && proof) {
    const code = await runtime.requestDashboardPair(proof);
    return jsonRes(res, code ? 202 : 409, { ok: !!code, code, state: 'owner_confirmation_pending' });
  }
  let authorized = !!proof && runtime.dashboardPaired(proof, owner);
  if (!authorized && typeof union === 'string' && /^on_[A-Za-z0-9]+$/.test(union)) {
    const verdict = ownerUnionIdVerdict(appId, owner, union);
    if (verdict === 'match') authorized = true;
    else if (verdict === 'lookup') {
      const result = await larkClient.resolveUnionIdFromOpenIdStrict(appId, owner);
      authorized = result.status === 'resolved' && result.unionId === union;
    }
  }
  if (!authorized || getStrictOwnerOpenId(appId) !== owner) return jsonRes(res, 403, { ok: false, error: 'owner_required' });
  if (req.method === 'GET') {
    const before = new URL(req.url ?? '/', 'http://localhost').searchParams.get('before') ?? undefined;
    return jsonRes(res, 200, { ok: true, ...runtime.status(owner, before) });
  }
  const body = await readJsonBodyOrBadJson<Record<string, unknown>>(req, res, 24 * 1024);
  if (body === BAD_JSON) return;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonRes(res, 400, { ok: false, error: 'bad_json' });
  if (getStrictOwnerOpenId(appId) !== owner) return jsonRes(res, 403, { ok: false, error: 'owner_required' });
  try {
    if (req.method === 'PUT') {
      if (!('config' in body)) return jsonRes(res, 400, { ok: false, error: 'missing_config' });
      const readiness = await saveOncallImprovementConfig(appId, owner, body.config);
      if (getStrictOwnerOpenId(appId) !== owner) return jsonRes(res, 403, { ok: false, error: 'owner_required' });
      return jsonRes(res, 200, { ok: true, ...runtime.status(owner), readiness });
    }
    if (action === 'playbook-skill') {
      const { name = 'oncall-playbook', previewOnly = true } = body;
      if (typeof name !== 'string' || typeof previewOnly !== 'boolean') throw new Error('invalid_playbook_skill_name');
      const directory = getBot(appId).config.defaultOncall;
      if (!directory?.enabled || !directory.workingDir) throw new Error('oncall_required');
      const operation = previewOnly ? inspectPlaybookSkill : ensurePlaybookSkill;
      return jsonRes(res, 200, { ok: true, ...operation(directory.workingDir, name, localeForBot(appId) === 'en' ? 'en' : 'zh') });
    }
    if (action === 'repair-permissions') {
      const draft = normalizeOncallSelfImprovementConfig('config' in body ? body.config : getBot(appId).config.oncallSelfImprovement);
      if (!draft) throw new Error('invalid_oncall_improvement_config');
      const result = await runtime.repairPermissions(draft);
      if (getStrictOwnerOpenId(appId) !== owner) return jsonRes(res, 403, { ok: false, error: 'owner_required' });
      return jsonRes(res, 200, result);
    }
    if ((action === 'check' || action === 'authorize') && 'config' in body) {
      const draft = normalizeOncallSelfImprovementConfig(body.config);
      if (!draft) return jsonRes(res, 400, { ok: false, error: 'invalid_oncall_improvement_config' });
      const result = action === 'check' ? await runtime.checkDraft(draft) : await runtime.authorizeDraft(draft);
      if (getStrictOwnerOpenId(appId) !== owner) return jsonRes(res, 403, { ok: false, error: 'owner_required' });
      return jsonRes(res, 200, { ok: true, ...result });
    }
    if (action === 'check') return jsonRes(res, 200, { ok: true, readiness: await runtime.check() });
    if (action === 'authorize') {
      const result = await runtime.requestAuthorization();
      if (getStrictOwnerOpenId(appId) !== owner) return jsonRes(res, 403, { ok: false, error: 'owner_required' });
      return jsonRes(res, 200, { ok: true, ...result });
    }
    if (action === 'oauth-callback') {
      if (typeof body.callbackUrl !== 'string') return jsonRes(res, 400, { ok: false, error: 'invalid_callback_url' });
      let draft: ReturnType<typeof normalizeOncallSelfImprovementConfig> | undefined;
      if ('config' in body && body.config !== undefined) {
        draft = normalizeOncallSelfImprovementConfig(body.config);
        if (!draft) return jsonRes(res, 400, { ok: false, error: 'invalid_oncall_improvement_config' });
      }
      const result = await runtime.completeAuthorization(body.callbackUrl, draft ?? undefined);
      if (getStrictOwnerOpenId(appId) !== owner) return jsonRes(res, 403, { ok: false, error: 'owner_required' });
      return jsonRes(res, result.ok ? 200 : 400, {
        ...result,
        ...(result.ok ? {} : { error: 'oauth_exchange_failed' }),
      });
    }
    if (action === 'retry-result-delivery') {
      runtime.retryResultDelivery(owner);
      return jsonRes(res, 202, { ok: true, ...runtime.status(owner) });
    }
    if (action === 'run') {
      if (typeof body.key !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(body.key)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_idempotency_key' });
      }
      const run = await runtime.run(body.key, owner);
      return jsonRes(res, 202, { ok: true, ...run });
    }
    if (typeof body.id !== 'string' || typeof body.version !== 'string') {
      return jsonRes(res, 400, { ok: false, error: 'invalid_proposal' });
    }
    if (action === 'rollback') {
      const rolledBack = runtime.rollback(body.id, owner, body.version);
      if (rolledBack) void runtime.refreshCard(body.id);
      return jsonRes(res, rolledBack ? 200 : 409, { ok: rolledBack, ...runtime.status(owner) });
    }
    if (action === 'approve' || action === 'reject') {
      const selected = body.selected;
      if (selected !== undefined && (!Array.isArray(selected) || !selected.every(id => typeof id === 'string'))) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_targets' });
      }
      const decision = runtime.decide({ id: body.id, version: body.version, owner, decision: action, selected });
      if (decision === 'approved' || decision === 'rejected') {
        const id = body.id;
        setImmediate(() => {
          try {
            if (decision === 'approved') runtime.processApplies();
            void runtime.refreshCard(id);
          } catch { logger.warn('[oncall-improvement] deferred application unavailable'); }
        });
      }
      const accepted = !['invalid_proposal', 'invalid_targets', 'superseded', 'conflict'].includes(decision);
      return jsonRes(res, accepted ? 202 : 409, { ok: accepted, state: decision });
    }
    return jsonRes(res, 404, { ok: false, error: 'unknown_action' });
  } catch (error) {
    if (error instanceof SensitiveTargetContentError) {
      return jsonRes(res, 400, { ok: false, error: 'sensitive_target_content', detail: error.detail });
    }
    const code = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'oncall_improvement_unavailable';
    return jsonRes(res, code === 'owner_required' ? 403 : code === 'configuration_changed' ? 409 : 400, { ok: false, error: code });
  }
}
for (const method of ['GET', 'PUT']) ipcRoute(method, '/api/oncall-self-improvement', (req, res) => oncallImprovementRequest(req, res));
for (const action of ['check', 'authorize', 'oauth-callback', 'run', 'approve', 'reject', 'rollback', 'pair', 'repair-permissions', 'playbook-skill', 'retry-result-delivery']) {
  ipcRoute('POST', `/api/oncall-self-improvement/${action}`, (req, res) => oncallImprovementRequest(req, res, action));
}

botConfigPutRoute<{ ownerGroupFollow?: unknown }>('/api/bot-owner-group-follow', 'ownerGroupFollow', {
  normalize: (body, spec) => {
    const parsed = coerceConfigValue(spec, JSON.stringify(body.ownerGroupFollow ?? null));
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, ownerGroupFollow: value ?? null }),
});

botConfigPutRoute<{ steward?: unknown }>('/api/bot-steward', 'steward', {
  normalize: (body, spec) => {
    const parsed = coerceConfigValue(spec, JSON.stringify(body.steward ?? null));
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, steward: value ?? null }),
  // 管家配置保存后立即对账任务看板卡：关掉 taskBoardCard / 换管家会话时，
  // 卡片当场变停用或移到新会话并收起旧卡，不必等下一次账本变化或 daemon 重启。
  afterApply: () => {
    try { void decisionBoardService?.taskBoardCard?.refresh(); } catch { /* 卡片对账失败不影响配置保存 */ }
  },
});

botConfigPutRoute<{ taskRouting?: unknown }>('/api/bot-task-routing', 'taskRouting', {
  normalize: (body, spec) => {
    const parsed = coerceConfigValue(spec, JSON.stringify(body.taskRouting ?? null));
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, taskRouting: value ?? null }),
});

botConfigPutRoute<{ superAgent?: unknown }>('/api/bot-super-agent', 'superAgent', {
  normalize: (body, spec) => {
    const parsed = coerceConfigValue(spec, JSON.stringify(body.superAgent ?? null));
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, superAgent: value ?? null }),
});

async function oncallTargetPresentation() {
  const deployment = readOncallDeploymentEnv();
  const settings = readOncallGroupSettings(config.session.dataDir, cachedLarkAppId);
  const secret = deployment.ONCALL_SERVICE_SECRET?.trim() ?? '';
  const state: Record<string, unknown> = { ...settings, credentialActive: Boolean(secret) };
  const routes = (() => { try { return getBot(cachedLarkAppId).config.oncallGroup?.routes ?? []; } catch { return []; } })();
  if (settings.connectionReady && secret && routes.length) {
    const conn = readOncallDeploymentConnection(config.session.dataDir, cachedLarkAppId, deployment);
    const tenantIds = [...new Set(routes.map(route => route.target.tenantId).filter(id => Number.isSafeInteger(id) && id > 0))];
    const entries = await Promise.all(tenantIds.map(async tenantId => {
      try {
        const tenantName = await readOncallBusinessName(normalizeOncallGroupTarget({ ...conn, tenantId }), secret);
        return [String(tenantId), { tenantName, connectionOk: true }] as const;
      } catch (error) {
        return [String(tenantId), { connectionOk: false, connectionError: error instanceof Error ? error.message : '连接校验失败' }] as const;
      }
    }));
    state.routeTargets = Object.fromEntries(entries);
  }
  if (!settings.target || !settings.connectionReady || !secret) return state;
  try {
    const tenantName = await readOncallBusinessName(loadOncallGroupTarget(config.session.dataDir, cachedLarkAppId, deployment), secret);
    return { ...state, tenantName, connectionOk: true };
  } catch (error) {
    return { ...state, connectionOk: false, connectionError: error instanceof Error ? error.message : '连接校验失败' };
  }
}

ipcRoute('GET', '/api/bot-oncall-target', requireBoundBot(async (_req, res) => {
  try { jsonRes(res, 200, { ok: true, ...await oncallTargetPresentation() }); }
  catch (error) { jsonRes(res, 400, { ok: false, error: error instanceof Error ? error.message : 'Oncall 目标配置无效' }); }
}));
ipcRoute('PUT', '/api/bot-oncall-target', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ target?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  try {
    saveOncallGroupTarget(config.session.dataDir, cachedLarkAppId, body?.target);
    jsonRes(res, 200, { ok: true, ...await oncallTargetPresentation() });
  }
  catch (error) { jsonRes(res, 400, { ok: false, error: error instanceof Error ? error.message : 'Oncall 目标配置无效' }); }
}));
ipcRoute('POST', '/api/bot-oncall-target/choices', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ tenantId?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (!Number.isSafeInteger(body?.tenantId) || Number(body.tenantId) <= 0) return jsonRes(res, 400, { ok: false, error: '请选择有效业务线' });
  try {
    const options = await loadOncallPresetOptions(config.session.dataDir, cachedLarkAppId, Number(body.tenantId));
    jsonRes(res, 200, { ok: true, ...options });
  } catch (error) { jsonRes(res, 400, { ok: false, error: error instanceof Error ? error.message : '区域和分类读取失败' }); }
}));

ipcRoute('POST', '/api/bot-oncall-target/check', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ tenantId?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  try {
    const deployment = readOncallDeploymentEnv();
    const secret = deployment.ONCALL_SERVICE_SECRET?.trim() ?? '';
    let target;
    if (body?.tenantId !== undefined) {
      if (!Number.isSafeInteger(body.tenantId) || Number(body.tenantId) <= 0) {
        return jsonRes(res, 400, { ok: false, error: '请选择有效业务线' });
      }
      target = normalizeOncallGroupTarget({ ...readOncallDeploymentConnection(config.session.dataDir, cachedLarkAppId, deployment), tenantId: Number(body.tenantId) });
    } else {
      target = loadOncallGroupTarget(config.session.dataDir, cachedLarkAppId, deployment);
    }
    const [choices, tenantName] = await Promise.all([
      readOncallChoices(target, secret, ''),
      readOncallBusinessName(target, secret).catch(() => ''),
    ]);
    jsonRes(res, 200, { ok: true, regions: Object.keys(choices.regions), ...(tenantName ? { tenantName } : {}), checkedAtMs: Date.now(), createPermissionVerified: false });
  } catch (error) { jsonRes(res, 400, { ok: false, error: error instanceof Error ? error.message : '连接校验失败' }); }
}));

botConfigPutRoute<{ oncallGroup?: unknown }>('/api/bot-oncall-group', 'oncallGroup', {
  normalize: (body, spec) => {
    const parsed = coerceConfigValue(spec, JSON.stringify(body.oncallGroup ?? {}));
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, oncallGroup: value }),
});

// Security-sensitive Bot caller → human Owner bindings. There is deliberately
// no free-form merge mode: each PUT replaces the complete target-Bot policy
// after the shared strict parser validates exact keys, both source ids, Owner
// union/email and duplicate identities. null clears the policy.
botConfigPutRoute<{ botActorOwnerBindings?: unknown }>(
  '/api/bot-actor-owner-bindings',
  'botActorOwnerBindings',
  {
    normalize: (body, spec) => {
      if (body.botActorOwnerBindings === null) return fieldOk(null);
      const parsed = coerceConfigValue(spec, JSON.stringify(body.botActorOwnerBindings ?? []));
      return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
    },
    respond: value => ({ ok: true, botActorOwnerBindings: value ?? null }),
  },
);

// Per-bot Codex App/CLI 无进展提醒 noProgressNotify（#1162）。Body
// `{ noProgressNotify?: { enabled?: boolean; cliEnabled?: boolean; timeoutMs?: number } | null }`:
//   • null/缺省 → 清回默认（App 开启 + 90s、CLI 关闭）
//   • {"enabled":false} → 仅静默 Lark 推送（立即生效，读实时 registry）
//   • {"cliEnabled":true} → 开启 CLI 通知（下一个 worker，默认 5/15 分钟）
//   • {"timeoutMs":300000} → 调整阈值（10000–3600000ms；App 下个 worker、CLI 热读取）
// 走 coerceConfigValue + applyConfigField（与 /config set 同一写盘 + 热更新路径）。
botConfigPutRoute<{ noProgressNotify?: unknown }>('/api/bot-no-progress-notify', 'noProgressNotify', {
  notBound: NOT_BOUND_BODY.okFalse,
  normalize: (body, spec) => {
    if (body.noProgressNotify === null) return fieldOk(null);
    const parsed = coerceConfigValue(spec, JSON.stringify(body.noProgressNotify ?? {}));
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, noProgressNotify: value ?? null }),
});

// Per-bot Claude Code prompt-cache override promptCache. Body
// `{ promptCache?: { ttl?, keepalive?: {...} } | null }`: null/缺省 → 删除本 bot 覆盖，
// 全部回落全局 config.json `promptCache`。保活由 daemon 空闲巡检实时读取，立即生效；
// ttl 在下一个 CLI spawn 生效。
botConfigPutRoute<{ promptCache?: unknown }>('/api/bot-prompt-cache', 'promptCache', {
  notBound: NOT_BOUND_BODY.okFalse,
  normalize: (body, spec) => {
    if (body.promptCache === null || body.promptCache === undefined) return fieldOk(null);
    const parsed = coerceConfigValue(spec, JSON.stringify(body.promptCache));
    // An all-blank form normalizes to nothing: same as clearing the override.
    if (!parsed.ok && parsed.reason === 'empty') return fieldOk(null);
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, promptCache: value ?? null }),
});

// Per-bot automatic continuation after transient provider failures. Body
// `{ providerRecovery?: { enabled?, maxWaitMinutes? } | null }`: null/缺省 → 删除本 bot
// 覆盖，回落全局 config.json `providerRecovery`（都没配 = 关闭）。daemon 实时读取：
// 新轮次立即按新值，关闭时正在等待的续跑收尾并发通知。
botConfigPutRoute<{ providerRecovery?: unknown }>('/api/bot-provider-recovery', 'providerRecovery', {
  notBound: NOT_BOUND_BODY.okFalse,
  normalize: (body, spec) => {
    if (body.providerRecovery === null || body.providerRecovery === undefined) return fieldOk(null);
    const parsed = coerceConfigValue(spec, JSON.stringify(body.providerRecovery));
    if (!parsed.ok && parsed.reason === 'empty') return fieldOk(null);
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, providerRecovery: value ?? null }),
});

// Per-bot Bot↔Bot loop breaker override. Body `{ botLoopBreaker?: { enabled?,
// limit? } | null }`: null/空 → 删除本 bot 覆盖、回落全局 config.json。实时读取。
botConfigPutRoute<{ botLoopBreaker?: unknown }>('/api/bot-bot-loop-breaker', 'botLoopBreaker', {
  notBound: NOT_BOUND_BODY.okFalse,
  normalize: (body, spec) => {
    if (body.botLoopBreaker === null || body.botLoopBreaker === undefined) return fieldOk(null);
    const parsed = coerceConfigValue(spec, JSON.stringify(body.botLoopBreaker));
    if (!parsed.ok && parsed.reason === 'empty') return fieldOk(null);
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, botLoopBreaker: value ?? null }),
});

// Per-bot execution admission overrides. null/缺省/空对象 → 删除本 bot 层并继承
// config.json；共享 normalizer 拒绝非法阈值，写盘后由容量 tick/准入实时读取。
botConfigPutRoute<{ executionConcurrency?: unknown }>('/api/bot-execution-concurrency', 'executionConcurrency', {
  notBound: NOT_BOUND_BODY.okFalse,
  normalize: (body, spec) => {
    if (body.executionConcurrency === null || body.executionConcurrency === undefined) return fieldOk(null);
    const parsed = coerceConfigValue(spec, JSON.stringify(body.executionConcurrency));
    if (!parsed.ok && parsed.reason === 'empty') return fieldOk(null);
    return parsed.ok ? fieldOk(parsed.value) : fieldInvalid(parsed.reason);
  },
  respond: value => ({ ok: true, executionConcurrency: value ?? null }),
});

async function inspectFeedbackReviewerWarnings(
  appId: string,
  feedback: FeedbackPolicyLayer | null,
  chatId?: string,
): Promise<FeedbackReviewerWarnings | undefined> {
  if (!feedback?.reviewers?.length) return;
  let emails = validateReviewerEntries(feedback.reviewers).filter(isResolvableReviewerEntry);
  if (!emails.length) return;

  try {
    const bot = getBot(appId).config;
    if (bot.apiOnly) return;
    if (chatId) {
      // The chat layer can inherit enablement and audience. Only inspect the
      // saved list entries that still come from this chat's effective layer.
      const trace = traceFeedbackPolicyForDelivery({ dataDir: config.session.dataDir, larkAppId: appId, chatId, bot });
      if (trace.effective?.audience !== 'reviewers' || trace.sources.reviewers !== 'chat') return;
      const effectiveReviewers = new Set(trace.effective.reviewers);
      emails = emails.filter(email => effectiveReviewers.has(email));
      if (!emails.length) return;
    } else if (feedback.enabled !== true || feedback.audience !== 'reviewers') {
      return;
    }

    // The config has already been written. Bound the time spent waiting for
    // the advisory lookup independently of the contact client's retry policy.
    const result = await runWithAbortDeadline('feedback reviewer lookup', 3000,
      () => resolveAllowedUsersWithMap(appId, emails));
    const definitive = new Set(result.definitiveMisses);
    const unresolved = emails.filter(email => definitive.has(email));
    const transient = emails.filter(email => !definitive.has(email) && result.entryStatus.get(email) === 'transient');
    if (unresolved.length || transient.length) return { unresolved, transient };
  } catch {
    return { unresolved: [], transient: emails };
  }
}

async function feedbackSaveResponse(appId: string, feedback: FeedbackPolicyLayer | null, chatId?: string) {
  const reviewerWarnings = await inspectFeedbackReviewerWarnings(appId, feedback, chatId);
  return { ok: true, feedback, ...(reviewerWarnings && { reviewerWarnings }) };
}

botConfigPutRoute<{ feedback?: unknown }>('/api/bot-feedback', 'feedback', {
  normalize: (body, spec) => optionalTextField(spec, body.feedback),
  respond: value => feedbackSaveResponse(cachedLarkAppId, value as FeedbackPolicyLayer | null),
});

ipcRoute('PUT', '/api/chat-feedback/:chatId', requireBoundBot(async (req, res, params) => {
  const appId = cachedLarkAppId;
  const body = await readJsonBodyOrBadJson<{ feedback?: FeedbackPolicyLayer | null }>(req, res);
  if (body === BAD_JSON) return;
  const feedback = body.feedback ?? null;
  const chatId = decodeURIComponent(params.chatId);
  const result = await setChatFeedbackPolicy(appId, chatId, feedback);
  if (!result.ok) return jsonRes(res, result.reason === 'bot_not_registered' ? 404 : 400, { ok: false, error: result.reason });
  jsonRes(res, 200, await feedbackSaveResponse(appId, feedback, chatId));
}, NOT_BOUND_BODY.okFalse));

ipcRoute('PUT', '/api/chat-pin-streaming-card/:chatId', requireBoundBot(async (req, res, params) => {
  const body = await readJsonBodyOrBadJson<{ enabled?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  if (typeof body.enabled !== 'boolean') return jsonRes(res, 400, { ok: false, error: 'invalid_enabled' });
  const result = await setChatStreamingCardPin(cachedLarkAppId, decodeURIComponent(params.chatId), body.enabled);
  if (!result.ok) return jsonRes(res, result.reason === 'bot_not_registered' ? 404 : 500, { ok: false, error: result.reason });
  jsonRes(res, 200, { ok: true, enabled: body.enabled, changed: result.changed });
}, NOT_BOUND_BODY.okFalse));

ipcRoute('GET', '/api/feedback-effective', requireBoundBot(async (req, res) => {
  const chatId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('chatId') || undefined;
  jsonRes(res, 200, { ok: true, trace: traceFeedbackPolicyForDelivery({
    dataDir: config.session.dataDir, larkAppId: cachedLarkAppId, chatId, bot: getBot(cachedLarkAppId).config,
  }) });
}, NOT_BOUND_BODY.okFalse));

// Per-bot 环境变量 env。Body `{ env: string, mode?: 'replace'|'merge', remove?: string[] }`。
// env 是原始文本：JSON 对象 / `{"env":{…}}` settings 片段 / .env / `export K=V` /
// `env \` 启动脚本行都认（parsePerBotEnvText），如 ANTHROPIC_BASE_URL+AUTH_TOKEN
// 让本 bot 走 GLM/第三方服务商。
//   • mode 缺省 'replace'（老客户端/脚本语义不变）：空白 → 清除；否则整份替换。
//   • mode 'merge'：在现有 env 上覆盖同名键；remove 列出的键删除。合并后为空 → 清除。
// 走 applyConfigField（与 /botconfig 同一写盘 + 内存热更新路径），next-session 生效。
// 值只写不读：回包只给变量名。
ipcRoute('PUT', '/api/bot-env', async (req, res) => {
  if (!cachedLarkAppId) return jsonRes(res, 503, { error: 'larkAppId_not_set' });
  let body: { env?: unknown; mode?: unknown; remove?: unknown };
  try { body = await readJsonBody<{ env?: unknown; mode?: unknown; remove?: unknown }>(req); }
  catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }

  const spec = findConfigField('env');
  if (!spec) return jsonRes(res, 500, { ok: false, error: 'spec_missing' });
  if (body.mode !== undefined && body.mode !== 'replace' && body.mode !== 'merge') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_mode' });
  }
  if (body.remove !== undefined && (!Array.isArray(body.remove) || body.remove.some(k => typeof k !== 'string'))) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_remove' });
  }
  const merge = body.mode === 'merge';
  const raw = typeof body.env === 'string' ? body.env : '';
  let incoming: Record<string, string> = {};
  if (raw.trim()) {
    const coerced = coerceConfigValue(spec, raw);
    if (!coerced.ok) return jsonRes(res, 400, { ok: false, error: coerced.reason });
    incoming = coerced.value as Record<string, string>;
  }
  // 合并在 bots.json 文件锁内基于盘上最新 env 计算，并发 merge/remove 不丢更新。
  const r = await applyPerBotEnvChange(cachedLarkAppId, {
    incoming,
    mode: merge ? 'merge' : 'replace',
    remove: body.remove as string[] | undefined,
  });
  if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
  jsonRes(res, 200, { ok: true, env: '', envKeys: r.envKeys });
});

// Codex credential policy: shared global login or an independent per-bot CODEX_HOME.
// ─── 会话环境变量（Dashboard「会话环境变量」，core/session-env*.ts）──────────
// 视图里的值一律打码；`maskAll=1` 由 Dashboard 给没有查看原文权限的访客加上，
// 连非凭据值也遮住。`/reveal` 只回单个变量的原文，Dashboard 只对本机 owner 转发。
function sessionEnvQuery(req: IncomingMessage): URLSearchParams {
  return new URL(req.url ?? '/', 'http://localhost').searchParams;
}
const sessionEnvViewOpts = (req: IncomingMessage) => ({ maskAll: sessionEnvQuery(req).get('maskAll') === '1' });
/** `?socket=` → tmux server: absent/`default` = default server. */
function sessionEnvSocketParam(raw: unknown): string | null {
  return typeof raw === 'string' && raw && raw !== 'default' ? raw : null;
}

ipcRoute('GET', '/api/bot-session-env', requireBoundBot(async (req, res) => {
  jsonRes(res, 200, { ok: true, ...botSessionEnvView(getBot(cachedLarkAppId).config, sessionEnvViewOpts(req)) });
}, NOT_BOUND_BODY.okFalse));

// Body `{ ops: [{op:'set',key,value} | {op:'unset',key} | {op:'reset',key}] }`：
// 在 bots.json 文件锁内改本 bot 的 env（= set）/ envUnset（= unset），内存热更，
// 下一个新会话生效。保留变量、身份包装接管的变量与 PATH/HOME 的去掉一律 400。
ipcRoute('PUT', '/api/bot-session-env', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ ops?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const r = await applyBotSessionEnvRequest(cachedLarkAppId, body?.ops);
  if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason, ...(r.key ? { key: r.key } : {}) });
  jsonRes(res, 200, { ok: true, ...botSessionEnvView(getBot(cachedLarkAppId).config, sessionEnvViewOpts(req)) });
}, NOT_BOUND_BODY.okFalse));

ipcRoute('GET', '/api/bot-session-env/reveal', requireBoundBot(async (req, res) => {
  const value = revealSessionEnvValue(sessionEnvQuery(req).get('key') ?? '', getBot(cachedLarkAppId).config);
  if (value === undefined) return jsonRes(res, 404, { ok: false, error: 'not_found' });
  jsonRes(res, 200, { ok: true, value });
}, NOT_BOUND_BODY.okFalse));

// 运行中会话实际拿到的环境（/proc/<CLI pid>/environ），只读、打码。
ipcRoute('GET', '/api/bot-session-env/live', requireBoundBot(async (req, res) => {
  const ds = findActiveBySessionId(sessionEnvQuery(req).get('sessionId') ?? '');
  if (!ds || ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const view = liveSessionEnvView(ds, sessionEnvViewOpts(req));
  jsonRes(res, view.ok ? 200 : 409, view);
}, NOT_BOUND_BODY.okFalse));

ipcRoute('GET', '/api/bot-session-env/live/reveal', requireBoundBot(async (req, res) => {
  const q = sessionEnvQuery(req);
  const ds = findActiveBySessionId(q.get('sessionId') ?? '');
  if (!ds || ds.larkAppId !== cachedLarkAppId) return jsonRes(res, 404, { ok: false, error: 'session_not_found' });
  const value = revealLiveSessionEnvValue(ds, q.get('key') ?? '');
  if (value === undefined) return jsonRes(res, 404, { ok: false, error: 'not_found' });
  jsonRes(res, 200, { ok: true, value });
}, NOT_BOUND_BODY.okFalse));

// 全局层视图：基线取本 daemon（fleet 共用 supervisor 环境），全局层读 config.json；
// 写全局层在 Dashboard 进程里做（它负责 config.json 的写入）。
ipcRoute('GET', '/api/session-env-global', async (req, res) => {
  const opts = sessionEnvViewOpts(req);
  jsonRes(res, 200, { ok: true, ...globalSessionEnvView(opts), tmuxServers: tmuxServersEnvView(opts) });
});

ipcRoute('GET', '/api/session-env-global/reveal', async (req, res) => {
  const q = sessionEnvQuery(req);
  const key = q.get('key') ?? '';
  const value = q.get('source') === 'tmux'
    ? revealTmuxServerEnvValue(sessionEnvSocketParam(q.get('socket')), key)
    : revealSessionEnvValue(key);
  if (value === undefined) return jsonRes(res, 404, { ok: false, error: 'not_found' });
  jsonRes(res, 200, { ok: true, value });
});

/** 本 daemon 正在运行的会话及其环境是否过期（Dashboard 汇总全 fleet）。 */
ipcRoute('GET', '/api/session-env-sessions', async (_req, res) => {
  jsonRes(res, 200, { ok: true, sessions: sessionEnvSessions() });
});

// Body `{ socket: string|null, key }`：从该 tmux server 的全局环境移除一个变量
// （set-environment -g -u）。只影响之后新建的 pane；只允许默认 server 和托管
// 会话所用的 socket。
ipcRoute('POST', '/api/session-env-tmux/remove', async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ socket?: unknown; key?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const r = removeTmuxServerGlobalEnv(sessionEnvSocketParam(body?.socket), typeof body?.key === 'string' ? body.key : '');
  jsonRes(res, r.ok ? 200 : r.error === 'server_not_running' ? 409 : 400, r);
});

ipcRoute('PUT', '/api/bot-env-policy', requireBoundBot(async (req, res) => {
  let body: { envPolicy?: unknown };
  try { body = await readJsonBody<{ envPolicy?: unknown }>(req); }
  catch { jsonRes(res, 400, { error: 'invalid JSON' }); return; }
  const spec = findConfigField('envPolicy')!;
  const c = body.envPolicy === null ? { ok: true as const, value: null } : coerceConfigValue(spec, JSON.stringify(body.envPolicy));
  if (!c.ok) { jsonRes(res, 400, { error: 'invalid environment policy' }); return; }
  const r = await applyConfigField(cachedLarkAppId, spec, c.value);
  if (!r.ok) { jsonRes(res, 400, { error: r.reason }); return; }
  jsonRes(res, 200, { ok: true, envPolicy: c.value });
}));

ipcRoute('PUT', '/api/bot-codex-auth-sync', requireBoundBot(async (req, res) => {
  let body: { codexAuthSync?: unknown };
  try { body = await readJsonBody<{ codexAuthSync?: unknown }>(req); }
  catch { return jsonRes(res, 400, { error: 'invalid_json' }); }
  if (body.codexAuthSync !== 'shared' && body.codexAuthSync !== 'isolated') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_codex_auth_sync' });
  }
  const spec = findConfigField('codexAuthSync');
  if (!spec) return jsonRes(res, 500, { ok: false, error: 'field_unavailable' });
  const r = await applyConfigField(cachedLarkAppId, spec, body.codexAuthSync);
  if (!r.ok) return jsonRes(res, 400, r);
  jsonRes(res, 200, { ok: true, codexAuthSync: body.codexAuthSync });
}));

// GET /api/bot-codex-config — where this bot's isolated Codex config.toml and
// AGENTS.md live (`<BOT_HOME>/codex/`, seeded ONCE from ~/.codex by the worker)
// and whether new sessions use them. Paths only, never file contents.
ipcRoute('GET', '/api/bot-codex-config', requireBoundBot(async (_req, res) => {
  let cfg;
  try { cfg = getBot(cachedLarkAppId).config; } catch { return jsonRes(res, 404, { ok: false, error: 'bot_not_found' }); }
  const path = isolatedCodexConfigPath(config.session.dataDir, cachedLarkAppId);
  const hostPath = hostCodexConfigPath();
  const agentsPath = isolatedCodexAgentsPath(config.session.dataDir, cachedLarkAppId);
  const hostAgentsPath = hostCodexAgentsPath();
  jsonRes(res, 200, {
    ok: true,
    isolated: botUsesIsolatedCodexHome(cfg),
    path,
    exists: existsSync(path),
    hostPath,
    hostExists: existsSync(hostPath),
    agentsPath,
    agentsExists: existsSync(agentsPath),
    hostAgentsPath,
    hostAgentsExists: hasReadableHostCodexAgents(hostAgentsPath),
  });
}));

// POST /api/bot-codex-config/resync — back the per-bot config.toml up to
// `config.toml.bak-<timestamp>` and replace it with the host copy (both 0600);
// AGENTS.md likewise when the host has one.
// Only for bots whose new sessions use the isolated CODEX_HOME; running
// sessions keep the config their Codex already loaded.
ipcRoute('POST', '/api/bot-codex-config/resync', requireBoundBot(async (req, res) => {
  const appId = cachedLarkAppId;
  let expectedHostAgents: boolean | undefined;
  try {
    const body = await readJsonBody<{ expectedHostAgents?: unknown }>(req, 4096);
    if (body?.expectedHostAgents !== undefined) {
      if (typeof body.expectedHostAgents !== 'boolean') return jsonRes(res, 400, { ok: false, error: 'invalid_expected_host_agents' });
      expectedHostAgents = body.expectedHostAgents;
    }
  } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
  if (cachedLarkAppId !== appId) return jsonRes(res, 409, { ok: false, error: 'bot_binding_changed' });
  let cfg;
  try { cfg = getBot(appId).config; } catch { return jsonRes(res, 404, { ok: false, error: 'bot_not_found' }); }
  if (!botUsesIsolatedCodexHome(cfg)) return jsonRes(res, 409, { ok: false, error: 'codex_home_not_isolated' });
  try {
    const result = resyncIsolatedCodexConfig({ botHome: botHomeForSessionDataDir(config.session.dataDir, appId), expectedHostAgents });
    if (!result.ok) {
      const status = result.error === 'host_config_missing' ? 404 : result.error === 'agents_resync_unconfirmed' ? 500 : 409;
      return jsonRes(res, status, result);
    }
    jsonRes(res, 200, result);
  } catch (error) {
    jsonRes(res, 500, { ok: false, error: 'resync_failed', message: (error as Error).message });
  }
}));

// PUT /api/bot-trigger-user-auth — 按触发人身份调用 CLI 的开关。Body
// `{ triggerUserAuth: object | null }`：null → 清除（关闭）。
//
// 走 coerceConfigValue + applyConfigField，与 /botconfig set 的 json 分支同一口径：
// ① 校验一致，拒绝原因（比如「fallback 不能是 device」）原样透出，不在这里另写一套
// 判断；② 落盘的是 **parser 归一化后的对象**。之前这里把 JSON.stringify 的结果直接
// 交给 applyConfigField，而 json kind 的 applyConfigField 不解析、原样写入，于是
// bots.json 里存的是一个 JSON **字符串**——三个后果都是静默的：
//   • getBot().config.triggerUserAuth 是 string，`?.enabled` 恒为 undefined，
//     功能实际从未生效（开关看着开了，凭证边界并没有建立）；
//   • parser 从未被调用，`fallback:'device'` 这类被刻意禁止的值也会 200 落盘；
//   • 下次 daemon 重启时 bot-registry 的 parser 抛 "must be an object"，整个
//     bots.json 加载失败 —— 一个开关把 daemon 拒启了。
const TRIGGER_USER_AUTH_UI_EDITABLE_KEYS = new Set(['enabled', 'tools', 'legacyFallback']);
// An older Dashboard bundle may omit credentialSource or delegateOnMention.
// In that case preserve the saved source and delegation choice through the merge.

ipcRoute('PUT', '/api/bot-trigger-user-auth', requireBoundBot(async (req, res) => {
  let body: { triggerUserAuth?: unknown; bytedcliOperationPreset?: unknown };
  try { body = await readJsonBody<typeof body>(req); }
  catch { return jsonRes(res, 400, { error: 'invalid_json' }); }
  if (body && Object.hasOwn(body, 'bytedcliOperationPreset')) {
    if (Object.hasOwn(body, 'triggerUserAuth')) return jsonRes(res, 400, { ok: false, error: 'ambiguous_bytedcli_operation_preset' });
    try {
      const result = await applyPluginBytedcliOperationPreset(cachedLarkAppId, body.bytedcliOperationPreset);
      if (result.ok) return jsonRes(res, 200, result);
      const conflict = ['bytedcli_operation_preset_unavailable', 'bytedcli_operation_preset_changed'].includes(result.reason);
      return jsonRes(res, conflict ? 409 : 400, { ok: false, error: result.reason });
    } catch { return jsonRes(res, 500, { ok: false, error: 'bytedcli_operation_preset_apply_failed' }); }
  }
  const spec = findConfigField('triggerUserAuth');
  if (!spec) return jsonRes(res, 500, { ok: false, error: 'field_unavailable' });

  // null → 清除整份配置（关闭）。applyConfigField 的 null 分支 delete key。
  let value: TriggerUserAuthConfig | null = null;
  if (body.triggerUserAuth !== null && body.triggerUserAuth !== undefined) {
    const incoming = body.triggerUserAuth;
    // 合并保存：dashboard 只回写 UI 展示的三个字段；接口支持但 UI 没有编辑器的
    // gitHost / gitTokenExchangeUrl 必须原样保留，否则用户只勾一个 tool 就会静默
    // 删掉「按当轮身份鉴权 git push」的配置。清除（body=null）仍是整份删除。
    let merged: unknown = incoming;
    if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
      let preserved: Record<string, unknown> = {};
      try {
        const prev = getBot(cachedLarkAppId).config.triggerUserAuth as
          Record<string, unknown> | undefined;
        if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
          preserved = Object.fromEntries(
            Object.entries(prev).filter(([k]) => !TRIGGER_USER_AUTH_UI_EDITABLE_KEYS.has(k)),
          );
        }
      } catch { /* 未注册 bot → applyConfigField 会给出 bot_not_registered */ }
      merged = { ...preserved, ...(incoming as Record<string, unknown>) };
      // A legacy config (tools only) shown with its derived capabilities, saved unchanged in that
      // respect, stays legacy: writing the list out would change what `--as user` does.
      try {
        const prev = getBot(cachedLarkAppId).config.triggerUserAuth;
        const sent = (incoming as { capabilities?: unknown }).capabilities;
        if (prev && prev.capabilities === undefined && Array.isArray(sent)) {
          const derived = capabilitiesOf({ ...prev, enabled: true });
          if (sent.length === derived.size && sent.every(c => derived.has(c as never))) {
            const legacy: Record<string, unknown> = { ...(merged as Record<string, unknown>), tools: prev.tools };
            delete legacy.capabilities;
            merged = legacy;
          }
        }
      } catch { /* 未注册 bot → applyConfigField 会给出 bot_not_registered */ }
    }
    // coerceConfigValue 吃 JSON 文本（与 IM 入口一致），返回 parser 归一化后的对象。
    const coerced = coerceConfigValue(spec, JSON.stringify(merged));
    if (!coerced.ok) return jsonRes(res, 400, { ok: false, error: coerced.reason, reason: coerced.reason });
    value = coerced.value as TriggerUserAuthConfig;
  }
  const r = await applyConfigField(cachedLarkAppId, spec, value);
  if (!r.ok) return jsonRes(res, 400, r);
  // 回响规范化后的实际生效值，前端保存后无需再拉一次聚合接口就能对齐。
  jsonRes(res, 200, { ok: true, triggerUserAuth: value });
}));

// PUT /api/bot-lark-tool-binding — lark-cli 固定绑定当前应用开关。Body `{ enabled?: boolean; larkToolBinding?: boolean }`
botConfigPutRoute<{ enabled?: unknown; larkToolBinding?: unknown }>('/api/bot-lark-tool-binding', 'larkToolBinding', {
  normalize: body => {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return fieldInvalid('no_valid_fields');
    const on = body.enabled === true || body.larkToolBinding === true;
    const off = body.enabled === false || body.larkToolBinding === false;
    if (!on && !off) return fieldInvalid('no_valid_fields');
    return fieldOk(on ? true : false);
  },
  respond: value => ({ ok: true, larkToolBinding: value !== false }),
});

// PUT /api/bot-lark-bot-document-delivery — 保存选择；运行时另按混合模式资格判断。
botConfigPutRoute<{ enabled?: unknown }>('/api/bot-lark-bot-document-delivery', 'larkBotDocumentDelivery', {
  normalize: body => {
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') return fieldInvalid('no_valid_fields');
    return fieldOk(body.enabled);
  },
  respond: value => ({ ok: true, enabled: value === true, larkBotDocumentDelivery: value === true }),
});

// PUT /api/bot-lark-user-owner-fallback — 没有发起人时 lark-cli --as user 用主人的飞书身份（默认开）。
// Body `{ enabled?: boolean; larkUserOwnerFallback?: boolean }`；每次调用实时读取，即时生效。
botConfigPutRoute<{ enabled?: unknown; larkUserOwnerFallback?: unknown }>('/api/bot-lark-user-owner-fallback', 'larkUserOwnerFallback', {
  normalize: body => {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return fieldInvalid('no_valid_fields');
    const on = body.enabled === true || body.larkUserOwnerFallback === true;
    const off = body.enabled === false || body.larkUserOwnerFallback === false;
    if (on === off) return fieldInvalid('no_valid_fields');
    return fieldOk(on);
  },
  respond: value => ({ ok: true, larkUserOwnerFallback: value !== false }),
});

// PUT /api/bot-auto-avoid-approval — 飞书开放平台卡审批草稿态自动避开开关。Body `{ enabled?: boolean; autoAvoidApproval?: boolean }`
botConfigPutRoute<{ enabled?: unknown; autoAvoidApproval?: unknown }>('/api/bot-auto-avoid-approval', 'autoAvoidApproval', {
  normalize: body => {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return fieldInvalid('no_valid_fields');
    const on = body.enabled === true || body.autoAvoidApproval === true;
    const off = body.enabled === false || body.autoAvoidApproval === false;
    if (on === off) return fieldInvalid('no_valid_fields');
    return fieldOk(on);
  },
  respond: value => ({ ok: true, autoAvoidApproval: value !== false }),
});
/** Machine-wide sandbox override reported consistently by dashboard GET and agent PUT. */
function dashboardSandboxEnvForce(): 'oncall' | 'scratch' | null {
  try {
    const mode = envSandboxMode(process.env.BOTMUX_SANDBOX);
    return mode === 'off' ? null : mode;
  } catch {
    return null;
  }
}

/**
 * The sandbox mode the worker will spawn this bot's CLI under
 * (resolveLocalSandboxMode: global BOTMUX_SANDBOX and the legacy readIsolation
 * flag folded in, remote backends exempt). It throws on a typo'd env and a
 * route must stay alive: fall back to the config-only resolver WITHOUT the env
 * leg, still honouring readIsolation (it implies oncall).
 */
function effectiveBotSandboxMode(cfg: BotConfig): SandboxMode {
  const backendType = resolvePairedBackendId(cfg.cliId, cfg.backendType, config.daemon.backendType) ?? 'pty';
  try {
    return resolveLocalSandboxMode({
      backendType,
      mojoConfig: cfg.mojo,
      configSandbox: cfg.sandbox,
      readIsolation: cfg.readIsolation === true,
      envValue: process.env.BOTMUX_SANDBOX,
    });
  } catch {
    return resolveSandboxMode({ configSandbox: cfg.sandbox, readIsolation: cfg.readIsolation === true });
  }
}

// GET /api/bot-trigger-user-auth-status — 当前策略 + 已授权人数 + 两条如实的
// 边界提示（token 存储保护程度、自带凭证的 MCP server）。
// 只回人数不回名单：谁授权过是成员关系，dashboard 没有理由把它摊给所有能登录的人。
//
// `?openId=` 是给已经知道 open_id 的集成方（例如管共享机器的 device daemon）
// 按人查询的入口。不带这个参数时响应与以前完全一致。带了且格式合法时，在同一
// 份聚合字段之外追加 `user`：
//   • `coverage` 恒为 `local-stores`。平台签发的授权（credentialSource 为
//     platform / auto）不在 `tools` 里；这里的 needs-login 不等于 turn 会被拒。
//   • `tools.bytedcli.basis=provider-probe`：实时 `bytedcli auth status`。
//   • `tools['lark-cli']`：有设备登录文件则为 authorized / file-present（不读
//     密文、不轮询进行中的 device flow）；否则若该人 legacy user-token 仍可用
//     （access 有效或还可刷新）则为 authorized / expiry-check，与 turn 的
//     lark-cli 回落一致。两者都没有才是 needs-login。
//   • `tools['user-token'].basis=expiry-check`：只看该人自己的 token 文件。
// 已知过期时间才带 expiresAt / refreshExpiresAt。不回 token 内容，也不因为
// 查询一个人而列出其他人。非法 open_id 直接 400，避免拼进文件路径。
ipcRoute('POST', '/api/bot-bytedcli-command-discovery', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<Record<string, unknown>>(req, res, 1024);
  if (body === BAD_JSON) return;
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'path')) {
    return jsonRes(res, 400, {ok: false, error: 'invalid_custom_command'});
  }
  const controller = new AbortController(), abort = () => controller.abort();
  req.once('aborted', abort);
  const responseClosed = () => {if (!res.writableEnded) abort();};
  res.once('close', responseClosed);
  try {
    const broker = requestBytedcliBrokers.get(req);
    if (!broker?.commandDiscoverySupported) return jsonRes(res, 503, {ok: false, error: 'discovery_unavailable'});
    const command = await broker.discoverCommand(body.path, controller.signal);
    jsonRes(res, 200, {ok: true, command});
  } catch (error) {
    const code = error instanceof BytedcliCommandDiscoveryError ? error.code
      : (error as Error)?.message === 'registered_command' ? 'registered_command'
      : (error as Error)?.message === 'invalid_custom_command' ? 'invalid_custom_command' : 'discovery_unavailable';
    jsonRes(res, code === 'busy' ? 429 : code === 'discovery_unavailable' ? 503 : 400, {ok: false, error: code});
  } finally {req.off('aborted', abort); res.off('close', responseClosed);}
}));

ipcRoute('GET', '/api/bot-trigger-user-auth-status', requireBoundBot(async (req, res) => {
  try {
    const openIdRaw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('openId');
    const openId = openIdRaw?.trim() ?? '';
    if (openId && !isUsableOpenId(openId)) {
      jsonRes(res, 400, { ok: false, error: 'invalid_open_id' });
      return;
    }
    const cfg = getBot(cachedLarkAppId).config;
    const policy = cfg.triggerUserAuth ?? null;
    const brand = normalizeBrand(cfg.brand);
    const authorizedCount = listAuthorizedUsers(cfg.larkAppId, brand).length;
    // Same verdict as the worker, on the mode its spawn resolves: only the
    // allowlist sandbox (oncall, legacy true, readIsolation) makes other
    // people's token files unreadable; scratch isolates writes only.
    const protection = tokenStoreProtection(effectiveBotSandboxMode(cfg));
    const mcpAdvisory = credentialBearingMcpAdvisory(scanCredentialBearingMcpServers());
    const extraPresentTools = new Set<TriggerUserAuthTool>();
    if (bytecloudBrokerEnabled(policy)) {
      const cliEntrypoint = readGlobalConfig().bytedcliBroker?.cliEntrypoint;
      if (cliEntrypoint) {
        try {
          accessSync(cliEntrypoint, fsConstants.X_OK);
          extraPresentTools.add('bytedcli');
        } catch { /* configured broker entrypoint is not executable */ }
      }
    }
    const effectiveToolPath = typeof cfg.env?.PATH === 'string' && cfg.env.PATH.trim() ? cfg.env.PATH : process.env.PATH;
    const missingManaged = missingManagedToolsAdvisory(policy, effectiveToolPath, extraPresentTools);
    // Platform-backed source: tell the UI whether this machine is bound so the
    // picker can say what `auto` / `platform` will actually do here.
    const platformUrl = platformCredentialsUrl();
    const user = openId
      ? await queryTriggerUserAuthStatus({ appId: cfg.larkAppId, brand, openId })
      : undefined;
    // Plugin management can update bindings from another process. Use the
    // committed membership without replacing the worker's other live settings.
    let currentBindings: Pick<BotConfig, 'plugins'> = { plugins: [] };
    if (getLoadedConfigProvenance() !== 'synthetic') {
      const rawBots = await readRawConfig(requireConfigPath());
      const botIndex = findEntryIndex(rawBots, cfg.larkAppId);
      if (botIndex >= 0) currentBindings = { plugins: rawBots[botIndex].plugins };
    }
    jsonRes(res, 200, {
      ok: true,
      policy,
      bytedcliOperationPolicy: requestBytedcliBrokers.get(req)?.operationPolicyStatus(cfg.triggerUserAuth),
      bytedcliCommandDiscoverySupported: requestBytedcliBrokers.get(req)?.commandDiscoverySupported === true,
      bytedcliOperationPresets: readPluginBytedcliOperationPresets(currentBindings),
      authorizedCount,
      credentialSource: credentialSourceOf(policy),
      credentialSources: {
        'lark-user': credentialSourceOf(policy, 'lark-user'),
        bytecloud: credentialSourceOf(policy, 'bytecloud'),
      },
      platformBound: platformUrl !== null,
      crossPrincipalIsolation: config.crossPrincipalInterruption,
      ...(platformUrl ? { platformCredentialsUrl: platformUrl } : {}),
      tokenStoreEnforced: protection.enforced,
      ...(protection.advisory ? { tokenStoreAdvisory: protection.advisory } : {}),
      ...(mcpAdvisory ? { mcpAdvisory } : {}),
      ...(missingManaged.missingTools.length ? {
        missingManagedTools: missingManaged.missingTools,
        missingToolsAdvisory: missingManaged.advisory,
      } : {}),
      ...(user ? { user } : {}),
    });
  } catch (e: any) {
    jsonRes(res, 500, { ok: false, error: e?.message ?? String(e) });
  }
}));

// Host-admin roster: kept separate from the existing aggregate/single-person status.
ipcRoute('GET', '/api/bot-trigger-user-auth/users', requireBoundBot(async (req, res) => {
  const controller = new AbortController(), abort = () => controller.abort();
  const closed = () => { if (!res.writableEnded) abort(); };
  req.once('aborted', abort); res.once('close', closed);
  if (req.aborted || res.destroyed) abort();
  try {
    const bot = getBot(cachedLarkAppId), cfg = bot.config;
    const roster = await listConfiguredAuthorizationUsers({
      appId: cfg.larkAppId, brand: normalizeBrand(cfg.brand), policy: cfg.triggerUserAuth, knownOpenIds: bot.resolvedAllowedUsers, signal: controller.signal,
    });
    const platformUrl = platformCredentialsUrl();
    jsonRes(res, 200, { ok: true, ...roster,
      ...(platformUrl ? { platformCredentialsUrl: platformUrl } : {}),
      credentialSources: {
        'lark-user': credentialSourceOf(cfg.triggerUserAuth, 'lark-user'),
        bytecloud: credentialSourceOf(cfg.triggerUserAuth, 'bytecloud'),
      },
    });
  } catch (error) {
    if (!controller.signal.aborted) jsonRes(res, 503, { ok: false, error: error instanceof PlatformAuthorizationError ? error.code : 'authorization_inventory_unavailable' });
  } finally {
    req.off('aborted', abort); res.off('close', closed);
  }
}));

// union_id withdraws machine platform permission; legacy open_id clears local stores.
ipcRoute('DELETE', '/api/bot-trigger-user-auth/users/:openId', requireBoundBot(async (_req, res, params) => {
  const openId = params.openId ?? '';
  if (openId.startsWith('on_')) {
    try {
      const result = await revokePlatformAuthorizationUser({ unionId: openId, sessionDataDir: config.session.dataDir });
      return jsonRes(res, 200, result);
    } catch (error) {
      return jsonRes(res, 503, { ok: false, error: error instanceof PlatformAuthorizationError ? error.code : 'authorization_revocation_unavailable' });
    }
  }
  if (!isUsableOpenId(openId)) return jsonRes(res, 400, { ok: false, error: 'invalid_open_id' });
  let cfg;
  try { cfg = getBot(cachedLarkAppId).config; }
  catch { return jsonRes(res, 404, { ok: false, error: 'bot_not_found' }); }
  const result = await revokeTriggerUserAuth({
    openId,
    appId: cfg.larkAppId,
    brand: normalizeBrand(cfg.brand),
    sessionDataDir: config.session.dataDir,
  });
  jsonRes(res, result.ok ? 200 : 400, result);
}));

// Per-bot riff 后端配置。Body `{ riff: string }`（原始 JSON 文本，如
// `{"baseUrl":"https://...","model":"gpt-5.5","reasoningEffort":"high"}`）：
// 空白 → 清除；否则按 json kind 解析后落盘。走 applyConfigField（与 /botconfig
// 同一写盘 + 内存热更新路径），next-session 生效。仅 backendType=riff 时使用。
/** riff 配置里 dashboard 可编辑的字段——PUT /bot-riff 只覆盖这些，其余保留。 */
// injectStatusLines 已从 dashboard UI 移除（恒默认开启）——不在此集合中意味着
// 存量 bots.json 值按「隐藏字段」原样保留。
const RIFF_UI_EDITABLE_KEYS = new Set(['baseUrl', 'sandboxCluster', 'agent', 'model', 'reasoningEffort', 'jwtEnv', 'systemPrompt', 'setupCommands']);

/** 发给浏览器前脱敏：明文 jwt / env（可能含各类密钥）绝不进 dashboard 响应。 */
function redactRiffForClient(riff: unknown): Record<string, unknown> | null {
  if (!riff || typeof riff !== 'object') return null;
  const { jwt: _jwt, env: _env, ...safe } = riff as Record<string, unknown>;
  return safe;
}

botConfigPutRoute<{ riff?: unknown }>('/api/bot-riff', 'riff', {
  normalize: (body, spec) => {
    const raw = typeof body.riff === 'string' ? body.riff : '';
    if (!raw.trim()) return fieldOk(null);  // 清除（显式清空整份 riff 配置，含隐藏字段）
    const coerced = coerceConfigValue(spec, raw);
    if (!coerced.ok) return fieldInvalid(coerced.reason);
    let value = coerced.value as Record<string, unknown>;
    // 合并保存：dashboard 只回写 UI 展示的字段；接口支持但 UI 未展示的字段
    // （templateId / jwt / env / logLevel / repos…）必须原样保留，否则用户只改
    // 一个 model 就会静默删掉认证等隐藏配置。
    const prev = (getBot(cachedLarkAppId).config.riff ?? {}) as Record<string, unknown>;
    const preserved = Object.fromEntries(Object.entries(prev).filter(([k]) => !RIFF_UI_EDITABLE_KEYS.has(k)));
    // Older dashboard clients do not send sandboxCluster or agent. Preserve a valid
    // existing selection for them (and keep legacy hidden agent values untouched);
    // a brand-new config follows Riff's BOE / codex defaults. New clients always
    // submit the explicit dropdown values.
    const sandboxCluster = value.sandboxCluster ?? prev.sandboxCluster ?? 'boe';
    if (!isValidRiffSandboxCluster(sandboxCluster)) return fieldInvalid('invalid_sandbox_cluster');
    if (value.agent !== undefined && !isValidRiffAgent(value.agent)) return fieldInvalid('invalid_agent');
    const agent = value.agent !== undefined ? value.agent : prev.agent;
    value = {
      ...preserved,
      ...value,
      sandboxCluster,
      ...(agent !== undefined ? { agent } : {}),
    };
    if (!isValidRiffBaseUrl(value.baseUrl)) return fieldInvalid('invalid_base_url');
    return fieldOk(value);
  },
  respond: value => ({ ok: true, riff: value ? JSON.stringify(redactRiffForClient(value), null, 2) : '' }),
});

// Per-bot herdr 后端放置配置。Body `{ herdr: string }`（原始 JSON 文本，如
// `{"sessionName":"default","placement":"split","tab":"3","chatTypes":["group"]}`）：
// 空白 → 清除；否则按 json kind 经 coerceConfigValue 严格校验（复用
// normalizeHerdrBackendConfig 归一，非法字段 400 显式拒绝，空对象清除）。走
// applyConfigField（与 /botconfig 同一写盘 + 内存热更新路径），next-session 生效。
// 仅有效后端为 herdr 时被 dashboard 展示；字段均非秘密，直接回显归一结果。
botConfigPutRoute<{ herdr?: unknown }>('/api/bot-herdr', 'herdr', {
  normalize: (body, spec) => {
    // 传错类型不能被当成「清除」：herdr 块决定话题是否进用户的个人 Herdr
    // 会话，误删会静默搬走已有会话的放置。只接受字符串；字段缺省（undefined）
    // 才视为清除。
    if (body.herdr !== undefined && typeof body.herdr !== 'string') {
      return fieldInvalid('invalid_herdr_config: herdr 必须是 JSON 文本字符串');
    }
    const raw = typeof body.herdr === 'string' ? body.herdr : '';
    if (!raw.trim()) return fieldOk(null);  // 清除
    const coerced = coerceConfigValue(spec, raw);
    if (!coerced.ok) return fieldInvalid(coerced.reason);
    return fieldOk(coerced.value);
  },
  respond: value => ({ ok: true, herdr: value ? JSON.stringify(value, null, 2) : '' }),
});

botConfigPutRoute<{ enabled?: unknown }>('/api/bot-hc-herdr-tabs', 'hcHerdrTabs', {
  normalize: body => typeof body?.enabled === 'boolean' ? fieldOk(body.enabled) : fieldInvalid('invalid_boolean'),
  respond: value => ({ ok: true, hcHerdrTabs: value === true }),
});

// Per-bot 最大同时活跃会话数 maxLiveWorkers。Body `{ maxLiveWorkers: number | null }`:
//   • 正整数  → 设上限；超过后 idle-worker sweeper 把最久未用的会话休眠到上限内
//   • null    → 清除（回落到内置默认 30）
// 走 applyConfigField（与 /config 同一写盘 + 内存热更新路径）：sweeper 每分钟读
// 实时 bot.config.maxLiveWorkers，免重启即生效。
botConfigPutRoute('/api/bot-max-live-workers', 'maxLiveWorkers', {
  normalize: nullableNumberField('maxLiveWorkers'),
  respond: value => ({ ok: true, maxLiveWorkers: value }),
});

// Per-bot 空闲会话自动休眠超时 idleSuspendMinutes。Body `{ idleSuspendMinutes: number | null }`:
//   • 正整数（分钟）→ 会话持续空闲超过该时长即休眠回收内存，与数量上限互不影响
//   • null          → 清除（关闭空闲 TTL，默认行为，仅受数量上限约束）
// 同样走 applyConfigField；sweeper 每分钟实时读 bot.config.idleSuspendMinutes，免重启生效。
botConfigPutRoute('/api/bot-idle-suspend-minutes', 'idleSuspendMinutes', {
  normalize: nullableNumberField('idleSuspendMinutes'),
  respond: value => ({ ok: true, idleSuspendMinutes: value }),
});

// Per-bot 关闭/清理时原生归档 Codex 的覆盖。Body `{ archiveCodex: true | false | null }`:
//   • true / false → 显式开 / 关，写进 bots.json（显式 false 也落盘，不随全局变化）
//   • null         → 删除覆盖，继承全局 sessionCleanup.archiveCodex
// 缺少该键或类型不对一律 400，不把空 body 当清除。走 applyConfigField（与 /config 同一
// 写盘 + 内存热更新路径），下一次关闭/清理即按新值冻结，已开始的关闭不受影响。
botConfigPutRoute('/api/bot-archive-codex', 'archiveCodex', {
  normalize: raw => {
    const value = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).archiveCodex : undefined;
    return value === null || typeof value === 'boolean' ? fieldOk(value) : fieldInvalid('invalid_archive_codex');
  },
  respond: value => ({ ok: true, archiveCodex: value }),
});

ipcRoute('PUT', '/api/bot-session-owner-reminder', requireBoundBot(async (req, res) => {
  const raw = await readJsonBodyOrBadJson<unknown>(req, res);
  if (raw === BAD_JSON) return;
  const result = await updateSessionOwnerReminderConfig(cachedLarkAppId, raw);
  if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.reason });
  return jsonRes(res, 200, { ok: true, sessionOwnerReminder: result.config });
}));

// Owning daemon validates, persists, then hot-applies the per-bot reminder policy.
ipcRoute('PUT', '/api/bot-long-task-reminder', requireBoundBot(async (req, res) => {
  /** Only structured preferences are accepted; no model prompts or message text. */
  const raw = await readJsonBodyOrBadJson<unknown>(req, res);
  if (raw === BAD_JSON) {
    return;
  }
  /** The store serializes this update with other concurrent bot configuration edits. */
  const result = await updateLongTaskReminderConfig(cachedLarkAppId, raw);
  if (!result.ok) {
    return jsonRes(res, 400, { ok: false, error: result.reason });
  }
  return jsonRes(res, 200, { ok: true, longTaskReminder: result.config });
}));

ipcRoute('PUT', '/api/bot-session-tag', requireBoundBot(async (req, res) => {
  const raw = await readJsonBodyOrBadJson<unknown>(req, res);
  if (raw === BAD_JSON) return;
  const result = await updateSessionTagConfig(cachedLarkAppId, raw);
  if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.reason });
  return jsonRes(res, 200, { ok: true, sessionTag: result.config });
}));

// Per-bot skill policy. Dashboard uses this for attach/detach; JSON policy
// still shares the same applyConfigField path as /botconfig.
botConfigPutRoute('/api/bot-skills', 'skills', {
  normalize: raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fieldInvalid('bad_json');
    const body = raw as { action?: unknown; name?: unknown; policy?: unknown };
    const current = getBot(cachedLarkAppId).config.skills;
    let next = current;
    if (body.action === 'attach') {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) return fieldInvalid('name_required');
      if (!readSkillRegistry().skills[name]) return fieldInvalid('skill_not_installed');
      next = attachSkillPolicy(current, name);
    } else if (body.action === 'detach') {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) return fieldInvalid('name_required');
      next = detachSkillPolicy(current, name);
    } else if (body.action === 'set') {
      if (body.policy === null) {
        next = undefined;
      } else {
        const parsed = readBotSkillPolicy(body.policy);
        if (!parsed) return fieldInvalid('invalid_policy');
        next = parsed;
      }
    } else {
      return fieldInvalid('invalid_action');
    }
    return fieldOk(next ?? null);
  },
  respond: () => ({ ok: true, skills: getBot(cachedLarkAppId).config.skills ?? null }),
});

// Per-bot file-sandbox selection. Body either:
//   { enabled: boolean }                 — legacy toggle (true = oncall)
//   { mode: 'off'|'oncall'|'scratch',    — tri-state + scratch sub-options
//     scratchStorage?, scratchTmpfsSizeMb?, scratchDenyPaths? }
// oncall = per-session bwrap/Seatbelt whitelist for bots shared with
// semi-trusted users; scratch = full-root COW throwaway sandbox (Linux) or an
// APFS clone of $HOME/project (macOS) for the owner's own disposable experiments.
ipcRoute('PUT', '/api/bot-sandbox', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ enabled?: unknown; mode?: unknown; scratchStorage?: unknown; scratchTmpfsSizeMb?: unknown; scratchDenyPaths?: unknown }>(req, res);
  if (body === BAD_JSON) return;

  let mode: 'off' | 'oncall' | 'scratch';
  if (typeof body.mode === 'string') {
    if (body.mode !== 'off' && body.mode !== 'oncall' && body.mode !== 'scratch') {
      return jsonRes(res, 400, { ok: false, error: 'bad_sandbox_mode' });
    }
    mode = body.mode;
  } else {
    mode = body.enabled === true ? 'oncall' : 'off';
  }
  if (mode === 'scratch' && process.platform !== 'linux' && process.platform !== 'darwin') {
    return jsonRes(res, 400, {
      ok: false,
      error: 'scratch_platform_unsupported',
      message: 'scratch 沙盒仅支持 Linux 与 macOS。',
    });
  }
  if (mode !== 'off') {
    try {
      const cfg = getBot(cachedLarkAppId).config;
      if (cfg.cliLaunchMode === 'forge-traex') {
        return jsonRes(res, 400, {
          ok: false,
          error: 'launch_mode_sandbox_conflict',
          message: 'Forge x TraeX 暂不支持文件沙盒。',
        });
      }
      // codexBrowser / existingAppServer conflicts are enforced by the shared
      // bot-config invariants on the bots.json WRITE below, which return the
      // canonical 409 reason (same contract as the legacy boolean toggle).
    } catch { /* Let the store return the canonical config error below. */ }
  }

  let scratch: { storage?: 'tmpfs' | 'disk'; tmpfsSizeMb?: number; denyPaths?: string[] } | undefined;
  if (mode === 'scratch') {
    if (body.scratchStorage !== undefined && body.scratchStorage !== 'tmpfs' && body.scratchStorage !== 'disk') {
      return jsonRes(res, 400, { ok: false, error: 'bad_scratch_storage' });
    }
    if (body.scratchTmpfsSizeMb !== undefined
      && (typeof body.scratchTmpfsSizeMb !== 'number' || body.scratchTmpfsSizeMb <= 0)) {
      return jsonRes(res, 400, { ok: false, error: 'bad_scratch_tmpfs_size' });
    }
    if (body.scratchDenyPaths !== undefined
      && (!Array.isArray(body.scratchDenyPaths) || body.scratchDenyPaths.some(x => typeof x !== 'string'))) {
      return jsonRes(res, 400, { ok: false, error: 'bad_scratch_deny_paths' });
    }
    scratch = {
      storage: body.scratchStorage as 'tmpfs' | 'disk' | undefined,
      tmpfsSizeMb: body.scratchTmpfsSizeMb as number | undefined,
      denyPaths: body.scratchDenyPaths as string[] | undefined,
    };
  }

  // File-sandbox policy is frozen onto each Session at creation and reused on
  // restore; this selection is intentionally next-session-only and cannot
  // mutate a live pane's profile.
  const r = await sandboxStore.updateBotSandboxMode(cachedLarkAppId, mode, scratch);
  if (!r.ok) {
    const status = r.reason === 'codex_browser_config_conflict'
      || r.reason === 'existing_app_server_sandbox_conflict' ? 409 : 400;
    return jsonRes(res, status, { ok: false, error: r.reason });
  }
  jsonRes(res, 200, { ok: true, sandbox: r.sandbox !== 'off', mode: r.sandbox });
}));

// Per-bot sandboxPaths (three-tier whitelist: readWrite / readOnly / deny).
// Body `{ readWrite?: string[]; readOnly?: string[]; deny?: string[] }`. Highest-
// precedence layer of the FsPolicy — an empty/absent tier falls back to the
// deny-by-default baseline. Passing all-empty CLEARS the field. next-session
// 生效：running sessions keep their spawn-time policy, only new spawns re-read it.
botConfigPutRoute<{ policy?: unknown }>('/api/bot-sandbox-network-policy', 'sandboxNetworkPolicy', {
  normalize: body => !body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => key !== 'policy') || !Object.hasOwn(body, 'policy')
    ? fieldInvalid('policy_required')
    : fieldOk(body.policy),
  respond: () => {
    const botConfig = getBot(cachedLarkAppId).config;
    const policy = botConfig.sandboxNetworkPolicy;
    // Same env view the worker's policy pre-check evaluates (daemon env +
    // composed global/bot session overlay), so warnings predict the refusal.
    const backendType = (resolvePairedBackendId(botConfig.cliId, botConfig.backendType, config.daemon.backendType) ?? 'pty') as BackendType;
    return { ok: true, sandboxNetworkPolicy: policy ?? null, warnings: policy ? networkPolicyWarnings(policy, sessionNetworkPolicyEnvView(process.env, botConfig, backendType)) : [] };
  },
});

ipcRoute('PUT', '/api/bot-sandbox-paths', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ readWrite?: unknown; readOnly?: unknown; deny?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const asList = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
  const r = await sandboxStore.updateBotSandboxPaths(cachedLarkAppId, {
    readWrite: asList(body.readWrite),
    readOnly: asList(body.readOnly),
    deny: asList(body.deny),
  });
  if (!r.ok) {
    // `reason` carries the human-readable text the dashboard shows verbatim.
    return jsonRes(res, 400, {
      ok: false,
      error: r.reason,
      ...(r.message ? { reason: r.message } : {}),
      ...(r.forbiddenReadWrite ? { forbiddenReadWrite: r.forbiddenReadWrite } : {}),
    });
  }
  jsonRes(res, 200, { ok: true, sandboxPaths: r.sandboxPaths ?? null });
}));

// Per-bot read-isolation toggle. Body `{ enabled: boolean }`. When on, this bot's
// CLI sessions run under macOS Seatbelt read-deny (siblings' creds/sessions/content
// unreadable). The macOS counterpart of the file sandbox above.
ipcRoute('PUT', '/api/bot-read-isolation', requireBoundBot(async (req, res) => {
  const larkAppId = cachedLarkAppId;
  const body = await readJsonBodyOrBadJson<{ enabled?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const enable = body.enabled === true;
  return withBotTurnMutation(larkAppId, async () => {
    // An idempotent request changes neither the durable policy nor any pane.
    // Return before pending/active/teardown guards so a dashboard refresh that
    // repeats the authoritative value cannot be rejected merely because the
    // bot is doing work.
    if (sandboxStore.getBotReadIsolation(larkAppId) === enable) {
      return jsonRes(res, 200, {
        ok: true,
        readIsolation: enable,
        suspendedSessions: 0,
        changed: false,
      });
    }
    // Close admission first and drain handlers that may already be awaiting
    // downloads/noteTurnReceived. Ledger preflight alone cannot see those
    // pre-accept turns; draining prevents a post-sweep send into a killed ds.
    const activeBotSessions = listActiveSessions().filter(ds => ds.larkAppId === larkAppId);
    // Registry state alone is insufficient: partial restore, an anchor
    // collision, or a failed staggered reattach can omit a durable active row
    // while its persistent pane still survives. Consult the same persisted
    // session source a restart will hydrate. Legacy unscoped active rows are
    // conservatively treated as this daemon's until explicitly closed.
    const persistedBotSessions = sessionStore.listSessions().filter(session =>
      session.larkAppId === larkAppId || !session.larkAppId,
    );
    const persistedActiveBotSessions = persistedBotSessions.filter(session =>
      session.status === 'active',
    );
    if (rejectProtectedSessionMutation(res, [
      ...activeBotSessions,
      ...persistedActiveBotSessions,
    ])) return;
    // Crash-transactional safety boundary: bots.json is the restart source of
    // truth, while a live tmux/herdr/zellij pane retains its old in-memory
    // Seatbelt profile. Persisting the new flag before tearing those panes down
    // creates an unrecoverable crash window because the restart path cannot
    // prove which exact read/write isolation profile a surviving pane runs.
    // Require explicit close first; with no active logical session there is no
    // owned pane a restart can reattach under the newly persisted policy.
    if (activeBotSessions.length > 0 || persistedActiveBotSessions.length > 0) {
      return jsonRes(res, 409, {
        ok: false,
        error: 'read_isolation_active_sessions',
      });
    }
    // `/close` intentionally returns after sending worker close IPC and marking
    // the row closed; persistent-pane destruction can lag. A closed row's pid
    // is deliberately not probed: PID alone has no birth identity and may have
    // been reused by an unrelated process. closeSession clears it atomically.
    // For current rows, the stamped persistent backend is the teardown proof.
    // Pre-stamp closed rows are not synchronously probed across three CLIs here:
    // that legacy shell fan-out blocks the daemon event loop, while any active
    // legacy row has already failed the active-session guard above.
    for (const session of persistedBotSessions) {
      if (session.adoptedFrom || session.title?.startsWith('Adopt:')) continue;
      const backendTypes: persistentBackend.PersistentBackendType[] =
        persistentBackend.isSuspendableBackendType(session.backendType)
          ? [session.backendType]
          : [];
      for (const backendType of backendTypes) {
        const backingName = persistentBackend.persistentSessionName(
          backendType,
          session.sessionId,
        );
        // tmux rows may be frozen onto the dedicated socket (`socketName`) and
        // hc rows onto the core they were created on; a name-only probe would
        // ask the default server and read a live pane as gone. Rows without a
        // recorded address resolve to the historical default target.
        const probe = backendType === 'zmx' || backendType === 'tmux' || backendType === 'hc'
          ? persistentBackend.probePersistentBackendTarget(persistentBackend.resolvePersistentBackendTarget(
            backendType, session.sessionId, session.persistentBackendTarget,
          ))
          : persistentBackend.probePersistentSession(backendType, backingName);
        if (probe !== 'missing') {
          return jsonRes(res, 409, {
            ok: false,
            error: 'read_isolation_teardown_unverified',
          });
        }
      }
    }
    // The worker FAIL-CLOSES (refuses to start the session) for a configured
    // readIsolation that cannot be enforced. Check this after the active-session
    // safety boundary so even an unsupported enable cannot obscure a surviving
    // old-policy pane with a less important validation error.
    if (enable && !readIsolationEnforceable(larkAppId)) {
      return jsonRes(res, 400, { ok: false, error: 'read_isolation_unenforceable' });
    }
    // With the gate closed and no active logical session, persistence is the
    // only mutation. updateBotReadIsolation writes bots.json atomically and
    // then publishes the same value to the daemon runtime before resolving.
    // A crash at any point can only lead to a cold spawn under the old or new
    // durable policy; there is no owned pane to reattach.
    const r = await sandboxStore.updateBotReadIsolation(larkAppId, enable);
    if (!r.ok) {
      const status = r.reason === 'codex_browser_config_conflict'
        || r.reason === 'existing_app_server_sandbox_conflict' ? 409 : 400;
      return jsonRes(res, status, { ok: false, error: r.reason });
    }
    jsonRes(res, 200, {
      ok: true,
      readIsolation: r.readIsolation,
      suspendedSessions: 0,
      changed: true,
    });
  });
}));

// Per-bot session backend override (pty | tmux | herdr | zellij | zmx), or clear it
// ('' / 'auto' / null → follow the daemon default). next-session 生效：running
// sessions keep their spawn-time backend (Session.backendType stamp), only new
// spawns read the new value — so switching here can't strand live sessions.
ipcRoute('PUT', '/api/bot-backend-type', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ backendType?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const raw = body.backendType;
  let next: BackendType | null;
  if (raw == null || raw === '' || raw === 'auto') next = null;
  else if (backendTypeStore.isEditableBackendType(raw)) next = raw;
  else return jsonRes(res, 400, { ok: false, error: 'invalid_backendType' });
  const effectiveBackendType = next ?? config.daemon.backendType;
  const availability = await ensureBackendAvailable(effectiveBackendType);
  if (!availability.ok) {
    return jsonRes(res, 409, {
      ok: false,
      error: 'backend_unavailable',
      backendType: effectiveBackendType,
      reason: availability.reason,
      manualCommand: availability.manualCommand,
    });
  }
  const r = await backendTypeStore.updateBotBackendType(cachedLarkAppId, next);
  if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
  jsonRes(res, 200, { ok: true, backendType: r.backendType, effectiveBackendType, version: availability.version });
}));

// 实时切换 UI 语言（locale），无需重启 daemon。`botmux lang` / Dashboard 语言开关
// 写盘后 POST 这个端点，让本 daemon 从磁盘重新读 locale 并热更新：
//   • 全局默认（~/.botmux/config.json 的 `lang`）→ setDefaultLocale（缺省回落 'zh'）；
//   • 本 bot 的 per-bot 覆盖（bots.json 的 `lang`）→ 同步进内存 bot.config.lang
//     （与 applyConfigField 同口径），让 `botmux lang --bot N` 跨进程写入也免重启。
// 卡片都在 daemon 端按消息实时渲染（localeForBot），所以下一条消息/卡片立即生效。
// 文件是单一事实源，本端点只是“立即重读”信号——不在此落盘（写入方已落盘）。
ipcRoute('POST', '/api/locale/reload', async (_req, res) => {
  const globalLang = readGlobalConfig().lang;
  const resolvedDefault: Locale = isLocale(globalLang) ? globalLang : 'zh';
  setDefaultLocale(resolvedDefault);

  let botLang: Locale | null = null;
  if (cachedLarkAppId) {
    try {
      const raw = await readRawConfig(requireConfigPath());
      const idx = findEntryIndex(raw, cachedLarkAppId);
      const entryLang = idx >= 0 ? raw[idx]?.lang : undefined;
      botLang = isLocale(entryLang) ? entryLang : null;
      getBot(cachedLarkAppId).config.lang = botLang ?? undefined;
    } catch { /* bot 未注册 / 读盘失败：全局已应用，per-bot 维持原值 */ }
  }

  // Push the resolved locale to this bot's live workers too. Cards render on the
  // daemon (already switched above), but a few user-facing strings originate in
  // the worker process (submit notices, CoCo adopt notes) — without this they'd
  // stay in the spawn-time language until the session restarts.
  const workerLocale: Locale = botLang ?? resolvedDefault;
  const reg = getActiveSessionsRegistry();
  if (cachedLarkAppId && reg) {
    for (const ds of reg.values()) {
      if (ds.larkAppId !== cachedLarkAppId || !ds.worker || ds.worker.killed) continue;
      try { ds.worker.send({ type: 'set_locale', locale: workerLocale }); } catch { /* worker gone */ }
    }
  }

  jsonRes(res, 200, { ok: true, defaultLocale: resolvedDefault, botLang });
});

// The Dashboard persists crossPrincipalInterruption=false before calling this
// endpoint. Runtime cleanup is intentionally daemon-owned because only the
// daemon can clear its in-memory timers and atomically terminalise its session
// rows. A missing handler fails closed instead of claiming cleanup succeeded.
ipcRoute('POST', '/api/xpi/disable', async (_req, res) => {
  if (!crossPrincipalInterruptionDisableHandler) {
    return jsonRes(res, 503, { ok: false, error: 'xpi_disable_handler_unavailable' });
  }
  try {
    const cancelled = await crossPrincipalInterruptionDisableHandler();
    jsonRes(res, 200, { ok: true, cancelled });
  } catch (err: any) {
    jsonRes(res, 500, { ok: false, error: ipcErrorText(err) });
  }
});

// Hot-reload the current daemon's per-bot config from bots.json after another
// process edits the shared config file. VC listener routing keeps its existing
// live update; OpenAPI reconciliation also runs for global/platform broadcasts.
ipcRoute('POST', '/api/bot-config/reload', requireBoundBot(async (_req, res) => {
  try {
    const latest = loadBotConfigs().find(bot => bot.larkAppId === cachedLarkAppId);
    if (!latest) return jsonRes(res, 404, { ok: false, error: 'bot_not_in_config' });
    getBot(cachedLarkAppId).config.vcMeetingAgent = latest.vcMeetingAgent;
    const openApiBaseUrlChanged = reloadBotOpenApiBaseUrl(cachedLarkAppId, latest.openApiBaseUrl);
    jsonRes(res, 200, { ok: true, larkAppId: cachedLarkAppId, vcMeetingAgentEnabled: latest.vcMeetingAgent?.enabled === true, openApiBaseUrlChanged });
  } catch (err: any) {
    jsonRes(res, 500, { ok: false, error: ipcErrorText(err) });
  }
}, NOT_BOUND_BODY.okFalse));

// Per-bot「默认工作目录模式」三选一（dashboard 单选；两个底层字段互斥）：
//   • off     → 清 defaultWorkingDir + 关 defaultOncall（新会话弹「选仓库」卡）
//   • default → 写 defaultWorkingDir + 关 defaultOncall（钉目录、跳过选仓库、不改权限）
//   • oncall  → 开 defaultOncall(+dir) + 清 defaultWorkingDir（新群自动绑+开放对话；
//               该目录经 resolveBotDefaultWorkingDir 的 layer-4 兜底覆盖该 bot 所有会话）
// 两字段在 oncallStore.setWorkingDirMode 的**同一个 rmwBotEntry 锁内**一次性原子写盘 +
// 同步内存：否则两个并发请求分别加锁写各自字段会交错，最终留下 defaultOncall.enabled 与
// defaultWorkingDir 同时存在的不一致态（GET/前端按 enabled 显示 oncall，但 runtime 的
// effectiveDefaultWorkingDir 优先用 defaultWorkingDir → UI 与实际目录背离；PR #311 Codex 评审）。
// next-session 生效（运行中会话需 /restart）。
ipcRoute('PUT', '/api/bot-working-dir-mode', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{
    mode?: unknown; workingDir?: unknown; autoWorktree?: unknown; autoWorktreeNotify?: unknown;
    traceDir?: unknown; createTraceDir?: unknown;
  }>(req, res);
  if (body === BAD_JSON) return;

  const mode = body.mode;
  if (mode !== 'off' && mode !== 'default' && mode !== 'oncall') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_mode' });
  }
  const workingDir = typeof body.workingDir === 'string' ? body.workingDir.trim() : '';
  // 「仅默认目录」模式下的「自动创建 worktree」开关；其余模式 setWorkingDirMode 会强制清掉。
  const autoWorktree = body.autoWorktree === true;
  if (body.autoWorktreeNotify !== undefined && typeof body.autoWorktreeNotify !== 'boolean') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_auto_worktree_notify' });
  }
  if (body.traceDir !== undefined && typeof body.traceDir !== 'string') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_trace_dir' });
  }
  if (body.createTraceDir !== undefined && typeof body.createTraceDir !== 'boolean') {
    return jsonRes(res, 400, { ok: false, error: 'invalid_create_trace_dir' });
  }

  // 非「关闭」模式必须给一个真实存在的目录。
  let resolvedPath = '';
  if (mode !== 'off') {
    if (!workingDir) return jsonRes(res, 400, { ok: false, error: 'workingDir_required' });
    const v = validateWorkingDir(workingDir);
    if (!v.ok) return jsonRes(res, 400, { ok: false, error: v.error });
    resolvedPath = v.resolvedPath;
  }

  const traceDir = body.traceDir?.trim();
  let resolvedTraceDir: string | undefined;
  if (mode === 'oncall' && traceDir) {
    const v = validateOncallTraceDir(traceDir, { createIfMissing: body.createTraceDir === true });
    if (!v.ok) return jsonRes(res, 400, { ok: false, error: v.error });
    resolvedTraceDir = v.resolvedPath;
  }
  const r = await oncallStore.setWorkingDirMode(cachedLarkAppId, mode, workingDir, autoWorktree, body.autoWorktreeNotify, traceDir);
  if (!r.ok) return jsonRes(res, 400, r);
  return jsonRes(res, 200, {
    ok: true, mode,
    defaultWorkingDir: r.defaultWorkingDir,
    defaultWorkingDirAutoWorktree: r.defaultWorkingDirAutoWorktree,
    defaultWorkingDirAutoWorktreeNotify: r.defaultWorkingDirAutoWorktreeNotify,
    defaultOncall: r.defaultOncall,
    resolvedPath: resolvedPath || undefined,
    resolvedTraceDir,
  });
}));

// Create a brand-new chat with this bot as creator/owner and `larkAppIds` as
// initial bot members. The dashboard's public route picks any online daemon
// to act as creator, then forwards here.
ipcRoute('POST', '/api/groups/create', requireBoundBot(async (req, res) => {
  let rawBody: unknown;
  try {
    rawBody = await readJsonBody<unknown>(req);
  } catch {
    return jsonRes(res, 400, { error: 'bad_json', accepted: false });
  }
  if (!isPlainJsonObject(rawBody)) {
    return jsonRes(res, 400, { ok: false, error: 'bad_json', accepted: false });
  }
  const body = rawBody as {
    name?: unknown;
    creatorLarkAppId?: unknown;
    larkAppIds?: unknown;
    userOpenIds?: unknown;
    ownerUnionIds?: unknown;
    transferOwnerUnionId?: unknown;
    transferOwnerTo?: unknown;
    notifyOwnerOpenId?: unknown;
    ownerNotice?: unknown;
    managerUserIds?: unknown;
    bindWorkingDir?: unknown;
    roleProfileId?: unknown;
    chatMode?: unknown;
    botCollaboration?: unknown;
    kickoffBotLarkAppId?: unknown;
    kickoffPrompt?: unknown;
  };
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
  // Legacy trusted callers may omit the creator from larkAppIds (or pass an
  // empty creator-only list); createGroupWithBots adds the bound bot implicitly.
  const normalizedLarkAppIds = normalizeGroupLarkAppIds(body.larkAppIds, { allowEmpty: true });
  if (!normalizedLarkAppIds.ok) {
    return jsonRes(res, 400, { ok: false, error: 'larkAppIds_required', accepted: false });
  }
  const larkAppIds = normalizedLarkAppIds.larkAppIds;
  // New callers pin the creator explicitly. Both exact identity and roster
  // membership are enforced only for that form; without the pin, preserve the
  // legacy implicit-creator contract instead of inventing a new requirement.
  if (body.creatorLarkAppId !== undefined) {
    if (typeof body.creatorLarkAppId !== 'string'
      || !body.creatorLarkAppId.trim()
      || body.creatorLarkAppId !== body.creatorLarkAppId.trim()) {
      return jsonRes(res, 400, { ok: false, error: 'invalid_creator_lark_app_id', accepted: false });
    }
    if (body.creatorLarkAppId !== cachedLarkAppId || !larkAppIds.includes(cachedLarkAppId)) {
      return jsonRes(res, 409, { ok: false, error: 'bot_mismatch', accepted: false });
    }
  }
  // userOpenIds, transferOwnerTo, notifyOwnerOpenId, managerUserIds are optional;
  // pre-validated upstream by the dashboard route. All open_ids MUST be in the
  // calling bot's app scope (caller is responsible — Lark open_ids are app-scoped,
  // see dashboard/operator-selector.ts).
  const userIds = Array.isArray(body.userOpenIds) && body.userOpenIds.every(x => typeof x === 'string')
    ? (body.userOpenIds as string[])
    : [];
  // Owner union_ids (tenant-stable) to pull bot owners into a federated group.
  const ownerUnionIds = Array.isArray(body.ownerUnionIds) && body.ownerUnionIds.every(x => typeof x === 'string')
    ? (body.ownerUnionIds as string[])
    : [];
  const transferOwnerUnionId = typeof body.transferOwnerUnionId === 'string' && body.transferOwnerUnionId.trim()
    ? body.transferOwnerUnionId.trim()
    : null;
  if (body.transferOwnerUnionId !== undefined
    && (!transferOwnerUnionId || !transferOwnerUnionId.startsWith('on_') || !ownerUnionIds.includes(transferOwnerUnionId))) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_transfer_owner_union_id', accepted: false });
  }
  const transferTo = typeof body.transferOwnerTo === 'string' && body.transferOwnerTo.trim()
    ? body.transferOwnerTo.trim()
    : null;
  const notifyTo = typeof body.notifyOwnerOpenId === 'string' && body.notifyOwnerOpenId.trim()
    ? body.notifyOwnerOpenId.trim()
    : null;
  const roleProfileId = typeof body.roleProfileId === 'string' && body.roleProfileId.trim()
    ? body.roleProfileId.trim()
    : null;
  if (roleProfileId && !isValidRoleProfileId(roleProfileId)) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id', accepted: false });
  }
  // Optional fields: chatMode, botCollaboration, kickoffBotLarkAppId,
  // kickoffPrompt, ownerNotice, managerUserIds. Absent → legacy behaviour byte for byte.
  const groupCreationExtras = parseGroupCreateOptions(body, {
    larkAppIds,
    creatorLarkAppId: cachedLarkAppId,
  });
  if (!groupCreationExtras.ok) return jsonRes(res, 400, { ok: false, error: groupCreationExtras.error, accepted: false });
  const bindWorkingDir = typeof body.bindWorkingDir === 'string' ? body.bindWorkingDir.trim() : '';
  let bindResolvedPath: string | undefined;
  if (bindWorkingDir) {
    const v = validateWorkingDir(bindWorkingDir);
    if (!v.ok) return jsonRes(res, 400, { ok: false, error: v.error, accepted: false });
    bindResolvedPath = v.resolvedPath;
  }
  if (isBoundBotApiOnly(cachedLarkAppId)) {
    return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled', accepted: false });
  }
  const effectiveUserIds = groupCreationExtras.managerUserIds?.length
    ? Array.from(new Set([...userIds, ...groupCreationExtras.managerUserIds]))
    : userIds;
  let createdChatId: string | undefined;
  try {
    const r = await createGroupWithBots({
      creatorLarkAppId: cachedLarkAppId,
      larkAppIds,
      name,
      userOpenIds: effectiveUserIds,
      ownerUnionIds,
      transferOwnerUnionId: transferOwnerUnionId ?? undefined,
      transferOwnerTo: transferTo ?? undefined,
      notifyOwnerOpenId: notifyTo ?? undefined,
      ...(groupCreationExtras.ownerNotice === false ? { ownerNotice: false as const } : {}),
      ...(groupCreationExtras.managerUserIds !== undefined ? { managerUserIds: groupCreationExtras.managerUserIds } : {}),
      bindWorkingDir: bindWorkingDir || undefined,
      roleProfileId: roleProfileId ?? undefined,
      ...(groupCreationExtras.kickoffBotLarkAppId !== undefined ? {
        kickoffBotLarkAppId: groupCreationExtras.kickoffBotLarkAppId,
        kickoffPrompt: groupCreationExtras.kickoffPrompt,
      } : {}),
      onChatCreated: chatId => { createdChatId = chatId; },
      ...(groupCreationExtras.chatMode ? { chatMode: groupCreationExtras.chatMode } : {}),
      ...(groupCreationExtras.botCollaboration
        ? { ensureBotCollaboration: async (chatId: string, joined: string[]) => { await ensureLocalBotChatGrantMatrix(chatId, joined); } }
        : {}),
    });
    jsonRes(res, 200, bindResolvedPath ? { ...r, bindResolvedPath } : r);
  } catch (e) {
    if (!createdChatId && isLarkTransportDisabledError(e)) {
      return jsonRes(res, 400, { ok: false, error: 'lark_transport_disabled', accepted: false });
    }
    // No `accepted:false` here: createChat may already have committed. Preserve
    // the id when the service reached its post-create checkpoint for recovery.
    jsonRes(res, 502, {
      ok: false,
      error: String((e as Error).message ?? e),
      ...(createdChatId ? { chatId: createdChatId } : {}),
    });
  }
}));

/** The optional `/api/groups/create` fields (absent = unchanged behaviour). */
export function parseGroupCreateExtras(body: {
  chatMode?: unknown;
  botCollaboration?: unknown;
  kickoffBotLarkAppId?: unknown;
  kickoffPrompt?: unknown;
  ownerNotice?: unknown;
  managerUserIds?: unknown;
}):
  | {
    ok: true;
    chatMode?: 'topic' | 'group';
    botCollaboration: boolean;
    kickoffBotLarkAppId?: string;
    kickoffPrompt?: string;
    ownerNotice?: boolean;
    managerUserIds?: string[];
  }
  | { ok: false; error: string } {
  return parseGroupCreateOptions(body);
}

/** The talk-only grant matrix between local bots in one chat, through each
 *  receiver's own daemon (the call CLI create-group / dispatch make). */
async function ensureLocalBotChatGrantMatrix(chatId: string, participantAppIds: string[]): Promise<void> {
  await ensureBotChatGrantMatrix(chatId, participantAppIds, {
    findDaemon: (larkAppId) => findOnlineDaemon(larkAppId, config.session.dataDir),
    secret: () => loadDaemonIpcSecret(),
  });
}

// Complete a deferred team-group owner transfer after another deployment has
// added the operator to the chat. The caller sends union_id so no app-scoped
// open_id crosses the dashboard/daemon or federation boundary.
ipcRoute('POST', '/api/groups/transfer-owner', requireBoundBot(async (req, res) => {
  const body = await readJsonBodyOrBadJson<{ chatId?: unknown; ownerUnionId?: unknown }>(req, res);
  if (body === BAD_JSON) return;
  const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
  const ownerUnionId = typeof body.ownerUnionId === 'string' ? body.ownerUnionId.trim() : '';
  if (!chatId.startsWith('oc_') || !ownerUnionId.startsWith('on_')) {
    return jsonRes(res, 400, { ok: false, error: 'invalid_owner_transfer' });
  }

  const transferred = await transferGroupOwner({
    creatorLarkAppId: cachedLarkAppId,
    chatId,
    ownerId: ownerUnionId,
    ownerIdType: 'union_id',
  });
  let notifyMessageId: string | null = null;
  let notifyError: string | null = null;
  // This bare @ is the deferred team-group form of the "group is ready" owner
  // notice, so the same machine-wide switch silences it; the transfer stays.
  if (transferred.ownerTransferredTo && config.groupOwnerNotice !== false) {
    try {
      // Feishu accepts union_id in an @ tag; keeping it stable avoids a second
      // app-scope lookup after the owner was added by another deployment.
      notifyMessageId = await sendMessage(
        cachedLarkAppId,
        chatId,
        `<at user_id="${ownerUnionId}"></at>`,
        'text',
      );
    } catch (e: any) {
      notifyError = e?.message ?? String(e);
    }
  }
  return jsonRes(res, 200, {
    ok: true,
    ...transferred,
    notifyMessageId,
    notifyError,
  });
}));

// ─── SSE event stream ──────────────────────────────────────────────────────

ipcRoute('GET', '/api/events', (_req, res) => {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    'connection': 'keep-alive',
  });
  // Initial flush so the client sees the connection alive immediately.
  res.write('retry: 5000\n\n');

  // Subscribe BEFORE snapshotting so no event published in the gap is missed.
  const off = dashboardEventBus.subscribe(ev => {
    res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev.body)}\n\n`);
  });

  // Replay the current active sessions as `session.spawned` right after
  // subscribing. `DashboardEventBus` has no buffer/replay, and the daemon
  // publishes its discovery descriptor BEFORE restoreActiveSessions() runs
  // (daemon.ts) — so a dashboard that hydrates (GET /api/sessions) during the
  // descriptor→restore window gets an EMPTY snapshot, and any restore-time
  // `announceSessionRow()` that fires before THIS subscription is established is
  // dropped. Without this replay the aggregator would then have neither a
  // snapshot row nor a spawned row, and later session.update/close patches would
  // be discarded as unknown-row. Replaying here makes SSE attach deterministic:
  // a row registered before subscribe arrives via this snapshot; one registered
  // after arrives via the live subscription above. Idempotent — both the
  // aggregator and the browser store upsert by sessionId, so any row also
  // delivered live just refreshes the same entry.
  try {
    const activeIds = new Set<string>();
    for (const ds of listActiveSessions()) {
      activeIds.add(ds.session.sessionId);
      // The same no-I/O remembered-usage projection feeds both this replay and
      // GET /api/sessions. No extra update frame is needed, and other SSE
      // connections receive nothing when a new subscriber attaches.
      res.write(`event: session.spawned\ndata: ${JSON.stringify({ session: composeActiveDashboardRow(ds, bulkDashboardRowOptions) })}\n\n`);
    }
    // Persisted active rows may be intentionally absent from the runtime Map
    // after an inconclusive exact-backend teardown. Replay them as dormant
    // upserts so SSE reconnects retain the same truthful state as GET
    // /api/sessions and never synthesize a closed row.
    for (const s of sessionStore.listSessions()) {
      if (s.status !== 'active' || activeIds.has(s.sessionId)) continue;
      res.write(`event: session.spawned\ndata: ${JSON.stringify({ session: composeRowFromPersistedActive(s, bulkDashboardRowOptions) })}\n\n`);
    }
    // Also replay sessions CLOSED during this run as `session.spawned` carrying a
    // closed row. The active-only replay above can't cover a restore-time zombie:
    // restoreActiveSessions registers it, announces it, then immediately probes it
    // 'missing' and closeSession()s it (evicting it from the active Map) — all
    // before a racing dashboard's SSE subscription exists. By connect time it is
    // neither in the active Map nor was it a closed row at the dashboard's early
    // (pre-restore) hydrate, so without this it stays invisible (or, if the
    // dashboard cached it active from before the restart, lingers as a stale
    // active row — hydrateSessions only upserts, never deletes absent rows).
    // Bounded to closedAt >= PROCESS_START_MS so we replay only this run's
    // closures (the full closed history is already served by GET /api/sessions
    // on hydrate). `session.spawned` (not session.update) because the row may be
    // unknown to the client — both consumers upsert by sessionId, and the closed
    // row's status:'closed' overwrites any stale active entry.
    for (const s of sessionStore.listSessions()) {
      if (s.status !== 'closed' || activeIds.has(s.sessionId)) continue;
      const closedMs = s.closedAt ? Date.parse(s.closedAt) : NaN;
      if (!Number.isFinite(closedMs) || closedMs < PROCESS_START_MS) continue;
      res.write(`event: session.spawned\ndata: ${JSON.stringify({ session: composeRowFromClosed(s, bulkDashboardRowOptions) })}\n\n`);
    }
  } catch (err) {
    logger.warn(`[dashboard-ipc] /api/events snapshot replay failed: ${err}`);
  }

  const hb = setInterval(() => {
    res.write(`event: heartbeat\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
  }, 15_000);

  res.on('close', () => { off(); clearInterval(hb); });
});

export function startIpcServer(opts: {
  port: number;
  host: string;
  /** Enable the production trusted-host boundary. The verifier reloads the
   * tiny secret file for each request so concurrent fleet bootstrap or a
   * deliberate secret repair cannot strand a daemon on a stale cached key.
   * Tests that omit this option retain the lightweight in-process server. */
  authRequired?: boolean;
  /** Trusted embedding seam: never selected by request body or Agent env. */
  bytedcliBroker?: BytedcliBroker;
  /** Share the daemon-frozen layout with Task4 worker isolation. */
  bytedcliHostLayout?: BytedcliHostLayout;
  /** Daemon restore barrier.  The socket/health route may come up early so its
   * descriptor is discoverable, but every state-bearing route waits until all
   * durable session owners have been registered. */
  ready?: Promise<void>;
  /** Upward-probe span on EADDRINUSE. Default DEFAULT_PROBE_SPAN (fleet daemons
   * step to the next free port so a port race can't crash boot). Core-only
   * (single in-sandbox service) sets 0 to BIND-OR-FAIL on the exact requested
   * port — riff's task-runner is told a fixed port and must not have the service
   * silently drift to another one. */
  maxProbe?: number;
  /** Core-only: the execution-capacity receiver IPC adapter, installed by the
   *  owning daemon. Absent on daemons that do not host the capacity authority. */
  executionCapacity?: { bootInstanceId: string; baseDir: string; leaseProvider?: import('../workflows/v3/runtime-host-contract.js').AttemptLeaseProvider };
  /** Core-only: this is a core-only service. The tight riff-facing route
   *  allowlist (routeIsCoreOnlyPublic) answers 503 while restoring and is public
   *  (no HMAC) — unless this process holds its native gateway's credential
   *  (core/native-gateway-credential.ts), which requires a signature there too.
   *  Every OTHER route still requires the trusted-host HMAC — this does NOT
   *  disable auth wholesale (codex P1). Also what EXPECTED_CORE_BOOT_HEADER is
   *  matched against. */
  coreOnlyPublicRoutes?: boolean;
}): Promise<IpcServerHandle> {
  setProjectWorkstreamPool({ findActiveBySessionId });
  configureProjectImportCardHostHooks({
    findCoordinatorSession: id => findActiveBySessionId(id)?.session,
    onCardAttached: async (_chatId, sid) => {
      const coord = findActiveBySessionId(sid);
      if (coord && isDispatchTaskTreeCardEnabled()) {
        await dispatchTaskTreeCards.refresh(taskTreeOrchestrator(coord)).catch(() => undefined);
      }
    },
  });
  let boundPort = opts.port;
  // Installed by the owning daemon before policy-bearing runtime requests.
  // This handler reuses the full request/response boot capability, not the
  // legacy outer header or a self-reported provider-close body.
  const capacityHandler = opts.executionCapacity
    ? Promise.all([import('../workflows/v3/execution-capacity-ipc.js'), import('../workflows/v3/receiver-run-birth.js')]).then(([{ createExecutionCapacityIpcHandler }, { createReceiverRunBirthAuthorizer }]) => createExecutionCapacityIpcHandler({
      receiverBot: cachedLarkAppId, ...opts.executionCapacity!, authorizeBirth: createReceiverRunBirthAuthorizer({ receiverBot: cachedLarkAppId, baseDir: opts.executionCapacity!.baseDir, findSession: findActiveBySessionId }), secret: () => {
        const secret = ipcAuthSecret(); if (!secret) throw new Error('capacity IPC auth unavailable'); return secret;
      },
    }))
    : undefined;
  const bytedcliBroker = opts.bytedcliBroker ?? createProductionBytedcliBroker({
    daemonBootId: getDaemonBootId(), dataDir: config.session.dataDir, findSession: findActiveBySessionId,
    policy: ds => getBot(ds.larkAppId).config.triggerUserAuth,
    canTalk: (ds, openId, unionId) => canTalk(ds.larkAppId, ds.chatId, openId, undefined, unionId, ds.chatType),
    identity: resolveVerifiedUserIdentity, unionIdentity: resolveVerifiedUserIdentityByUnionId,
    schedule: (app, taskId) => scheduler.getScheduleAuthorityRecord(taskId, app),
    requestActorAuthorization:requestBrokerActorAuthorization,
  }, opts.bytedcliHostLayout ? freezeBytedcliHostLayout(opts.bytedcliHostLayout) : undefined);
  const server: Server = createServer(async (req, res) => {
    requestBytedcliBrokers.set(req, bytedcliBroker);
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const method = req.method ?? 'GET';
      if (method === 'POST' && url.pathname.startsWith('/__capacity-ipc/v1/')) {
        if (!capacityHandler) return jsonRes(res, 503, { ok: false, error: 'capacity receiver adapter not installed' });
        if (opts.ready) await opts.ready;
        return (await capacityHandler)(req, res);
      }
      const coreOnlyRoute = opts.coreOnlyPublicRoutes === true && routeIsCoreOnlyPublic(method, url.pathname);
      // Unsigned on a core-only service, except on a native gateway core that
      // holds its gateway's credential: there they authenticate like any route.
      const coreOnlyPublic = coreOnlyRoute && !nativeGatewayCoreCredential();
      const publicRoute = routeHasPublicAccess(method, url.pathname) || coreOnlyPublic;
      // Readiness barrier (codex P1): the core-only control routes
      // (routeIsCoreOnlyPublic) must NOT enter their handlers until restore
      // completes — a trigger during 'starting' races durable restore. Gate
      // them at the server level, before authentication, so it doesn't depend
      // on the caller probing /healthz first; they answer 503 rather than wait
      // on `ready`. /healthz itself reports 503 via its own handler.
      if (coreOnlyRoute && coreOnlyNotReady()) {
        return jsonRes(res, 503, { ok: false, status: 'starting', error: 'core-only service is still restoring; retry after /healthz returns 200' });
      }
      const capabilityRoute = routeHasNarrowUntrustedAuth(method, url.pathname);
      const trustedHostDismissRoute = method === 'POST' && /^\/api\/groups\/[^/]+\/dismiss$/.test(url.pathname);
      if (opts.authRequired && !publicRoute) {
        // A native gateway core that received its gateway's credential also
        // trusts a request signed with it (core/native-gateway-credential.ts).
        // Tried first: a failed verification records no nonce, so a request
        // signed with the Dashboard secret still verifies below. Everywhere
        // else there is no such credential and this is the Dashboard secret
        // check alone.
        const gatewaySecret = nativeGatewayCoreCredential();
        const gatewayAuth = gatewaySecret
          ? trustedHostAuthorized(req, url.pathname, boundPort, gatewaySecret)
          : undefined;
        const secret = gatewayAuth?.ok ? gatewaySecret : ipcAuthSecret();
        const auth = gatewayAuth?.ok
          ? gatewayAuth
          : secret
            ? trustedHostAuthorized(req, url.pathname, boundPort, secret)
            : { ok: false as const, reason: 'secret_unavailable' };
        if (auth.ok) {
          trustedHostRequests.add(req);
          trustedHostRequestSecrets.set(req, secret!);
        } else if (!capabilityRoute) {
          return jsonRes(res, trustedHostDismissRoute ? 403 : 401, { ok: false, error: 'unauthorized', reason: auth.reason });
        }
        if (gatewaySecret && !gatewayAuth?.ok && routeIsNativeGatewayExclusive(url.pathname)) {
          return jsonRes(res, 403, { ok: false, error: 'native_gateway_credential_required' });
        }
      }
      if (!publicRoute && !coreOnlyRoute && opts.ready) {
        await opts.ready;
        if (req.aborted || req.destroyed || res.destroyed) return;
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.pattern.exec(url.pathname);
        if (!m) continue;
        const params: Record<string, string> = {};
        try {
          for (let i = 0; i < r.keys.length; i++) {
            params[r.keys[i]] = decodeURIComponent(m[i + 1]);
          }
        } catch (err) {
          if (err instanceof URIError) {
            return jsonRes(res, 400, { ok: false, error: 'invalid_url_encoding' });
          }
          throw err;
        }
        const expectedCoreBoot = req.headers[EXPECTED_CORE_BOOT_HEADER];
        if (coreBootMismatch(expectedCoreBoot, opts.coreOnlyPublicRoutes === true, getDaemonBootId())) {
          return jsonRes(res, 409, { ok: false, error: 'core_boot_changed' });
        }
        const actor = isTrustedHostIpcRequest(req)
          ? decodeConfigActorHeader(req.headers[CONFIG_ACTOR_HEADER])
          : undefined;
        await withConfigActor(actor, () => r.handler(req, res, params));
        return;
      }
      jsonRes(res, 404, { error: 'not_found', path: url.pathname });
    } catch (err) {
      logger.error('[dashboard-ipc] handler error', err);
      if (!res.headersSent) jsonRes(res, 500, { error: ipcErrorText(err) });
    }
  });
  // Probe upward on EADDRINUSE instead of a single fixed bind: a second botmux
  // instance resolving the same IPC port (BOTMUX_DAEMON_IPC_BASE_PORT + idx)
  // would otherwise reject and take the whole daemon down at startup (the caller
  // in daemon.ts awaits this unguarded). The daemon republishes the returned
  // (bound) port into its descriptor so the dashboard still discovers it.
  return listenWithProbe({
    server,
    port: opts.port,
    host: opts.host,
    maxProbe: opts.maxProbe,
    log: (m) => logger.warn(`[dashboard-ipc] ${m}`),
  }).then((port) => {
    boundPort = port;
    // Restored current-session handoffs wait for the normal session restore
    // barrier. The controller never depends on the removed workspace/process.
    workspaceRecycleRuntime.start();
    void (opts.ready ?? Promise.resolve()).then(() => workspaceRecycleRuntime.recoverDeferred())
      .catch(error => logger.warn(`[workspace-recycle] deferred recovery failed: ${String(error)}`));
    server.once('close', () => {
      workspaceRecycleRuntime.stop();
      sessionAuthRequests.disposeAndClear();
      relayedTurnReplyInFlight = 0;
      relayedTurnReplySessionInFlight.clear();
      relayedTurnReplyQuota.clear();
  relayedTurnReplyResultCache.clear();
    });
    return {
    port,
    // server.close() only stops accepting: its callback waits for every already
    // accepted socket to finish. A request whose body we abandoned (the 413
    // early return resumes the request and answers without reading the rest)
    // can leave such a socket behind: on Bun 1.4.4, when the client is Bun's
    // global fetch on a keep-alive connection, it stays open until the runtime
    // reclaims it about 6 s later, and close() waits all that time (node:http
    // clients, which every production loopback caller uses, do not leave it).
    // Daemon teardown awaits this close. Close connections before stopping the
    // listener to avoid keep-alive delays, then cancel and join broker-owned
    // provider/child cleanup even when an HTTP response has already finished.
    // In-flight clients can see a reset while that owned cleanup settles.
    retireBytedcliSession: (sessionId, generation) => bytedcliBroker.retireSession(sessionId, generation),
    close: async () => {
      server.closeAllConnections?.();
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      await bytedcliBroker.close();
      await stopped;
    },
  };
  });
}
