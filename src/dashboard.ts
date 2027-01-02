import { parseByteRange } from './core/decision-board/files.js';
import { resolveBotLoopBreaker } from './core/bot-loop-breaker-config.js';
import { WecomDashboard } from './dashboard/wecom/index.js';
import { detectLegacyDingtalkConfig } from './core/dingtalk-migration.js';
import { selectSessionPage } from './dashboard/session-pagination.js';
import {
  compactSessionRows,
  filterSessionRows,
  parseSessionListQuery,
  selectTopSessions,
  type SessionListQuery,
} from './dashboard/session-compact.js';
import {
  acceptsPackedSessionPage,
  packSessionRows,
  projectSessionRowsForList,
} from './dashboard/session-list-transport.js';
import { DEFAULT_SESSION_TITLE_MODE, type SessionTitleMode } from './core/session-title-mode.js';
import {
  createSessionContentSearch,
  selectContentMatchesForSessions,
  type ContentMatch,
} from './dashboard/session-content-search.js';
import { TopicIndexError } from './services/topic-search/query.js';
import { queryTopicSearchOffMainThread } from './dashboard/topic-search-client.js';
import * as sessionStore from './services/session-store.js';
import { proxySessionStopControl } from './dashboard/session-stop-control.js';
import { prepareDashboardGroupCreate } from './core/group-ipc-options.js';
import { groupSerialInputOrOff } from './core/group-serial-input.js';
// src/dashboard.ts
import { createServer, get as httpGet, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { applyVcMeetingInviterPolicyPatch } from './services/vc-meeting-inviter-policy.js';
import { applyVcMeetingListenerChatPolicyPatch } from './services/vc-meeting-listener-chat-policy.js';
import type { Duplex } from 'node:stream';
import {
  readFileSync, existsSync, mkdirSync, readdirSync, writeFileSync, statSync, createReadStream, realpathSync,
} from 'node:fs';
import { atomicWriteFileSync } from './utils/atomic-write.js';
import { join, dirname, extname, resolve, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { handlePluginSettingsRequest } from './core/plugins/dashboard-settings.js';
import { createHostPluginMarket, PluginMarketError } from './dashboard/plugin-market.js';
import { pluginRecordHash } from './core/plugins/mutation-guard.js';
import { withPluginServiceLock } from './core/plugins/service-manager.js';
import { assertPluginPrerequisitesReady } from './core/plugins/prerequisites.js';
import { createConfigApi } from './core/plugins/runtime.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { logger } from './utils/logger.js';
import { isStandaloneBinary } from './core/self-spawn.js';
import { handleXtermVendorHttp } from './core/xterm-vendor-serve.js';
import { currentUpdateStrategy, replaceStandaloneBinary, applyStandaloneUpdate, releaseAssetName, type BinaryUpdatePhase } from './core/binary-self-update.js';
import { gracefulProcessExitCode } from './pm2-graceful-exit.js';
import { config, isWildcardBindHost } from './config.js';
import { createCompanionApi, loadCompanionSecret, type CompanionRuntime } from './dashboard/companion-api.js';
import { handleOncallServiceSecret } from './dashboard/oncall-service-secret.js';
import { handleBotWorkspaceAgentsApi } from './dashboard/bot-workspace-agents-api.js';
import {
  readTeamRoleForDisplay,
  withTeamRoleLock,
  updateTeamRole,
} from './core/role-resolver.js';
import { readBotsJsonOrEmpty, readConfiguredBotCount } from './setup/bots-store.js';
import { resolveBotsConfigFile } from './core/config-dir.js';
import { findInvalidAllowedUserEntries, hasOwnerEntry, isMobileEntry } from './setup/bot-config-editor.js';
import { listenWithProbe, LISTEN_RELEASE_WEDGED_CODE, type VerifyBoundResult } from './utils/listen-with-probe.js';
import {
  parseCookie, buildSetCookie, verifyHmac, cliAuthBind,
  projectWorkbenchOperationCapabilities, previewInteractionWriteAllowed,
  loadPersistedToken, loadOrCreatePersistedToken, rotatePersistedToken,
  loadDashboardSecret, loadOrCreateDashboardSecret, describeDashboardTokenError,
} from './dashboard/auth.js';
import {
  isPlatformDashboardAuthSessionId,
  isPlatformDashboardAuthSessionLiveForBindings,
  platformAuthSessionsToRevoke,
  resolveDashboardIdentity,
  resolveDashboardRequestGate,
  isDashboardCoManager,
  isPlatformDashboardOwner,
  resolvePlatformRequestBinding,
  type DashboardRequestIdentity,
} from './dashboard/request-identity.js';
import { localPeerRequestAllowed } from './dashboard/local-peer.js';
import { AuthSessionConnectionRegistry } from './dashboard/auth-session-connections.js';
import { createDashboardEventsStream, type DashboardEventAudience } from './dashboard/events-sse.js';
import {
  ControlCsrfTokens,
  classifyManagementUpgrade,
  guardControlRequest,
  injectControlCsrfMeta,
  managementUpgradeOrigin,
} from './dashboard/control-csrf.js';
import { DaemonRegistry, botsRosterSignature, trackRosterFrames } from './dashboard/registry.js';
import { fanoutCrossPrincipalInterruptionDisable } from './dashboard/xpi-disable-fanout.js';
import { Aggregator, subscribeDaemon, type DaemonConnectedContext } from './dashboard/aggregator.js';
import { reconcileAllDaemonSessions, reconcileDaemonSchedules, reconcileDaemonSnapshot } from './dashboard/daemon-reconcile.js';
import { createSessionPresentationCoordinator } from './dashboard/session-presentation.js';
import {
  adoptSessionGroupFields,
  compactGroupsMatrix,
  groupsNamesMatrix,
  createGroupsMatrixSnapshot,
  dashboardEventInvalidatesGroupsMatrix,
  enrichSessionsWithGroupNames,
  roleWriteShouldInvalidate,
  type GroupsMatrix,
} from './dashboard/groups-matrix-snapshot.js';
import { createInsightsSummaryCache } from './dashboard/insights-summary-cache.js';
import { handleInsightsTrajectoryApi } from './dashboard/insights-trajectory-api.js';
import {
  parseDashboardAskAnswerRequest,
  proxyDashboardAskAnswer,
} from './dashboard/desktop-asks.js';
import { createHostTerminalManager } from './dashboard/host-terminal.js';
import { createSessionPreviewProxy, type PreviewProxyResolution } from './dashboard/preview-proxy.js';
import {
  mintPreviewContentCapability,
  verifyPreviewContentCapability,
} from './dashboard/preview-content-capability.js';
import {
  previewDescriptorFromRow,
  previewTeardownForDaemonEvent,
  seedSessionPreviewFingerprintFromRow,
  projectSessionDetailForBrowser,
  projectSessionPreviewEventForBrowser,
  projectSessionPreviewsForBrowser,
  resolveSessionPreviewForProxy,
} from './dashboard/preview-contract.js';
import {
  safeSessionPreviewTarget,
  sameSessionPreviewTarget,
  sessionPreviewTargetStillOwned,
  type SessionPreviewTarget,
} from './core/session-preview.js';
import { pickCreatorForGroup } from './dashboard/operator-selector.js';
import { buildTeamGroupCreatePayload, planGroupCreator } from './dashboard/team-group.js';
import { jsonRes } from './dashboard/http.js';
import { installBufferedCompression, sendStaticAsset } from './utils/http-compression.js';
import { handleCustomizationApi } from './dashboard/customization-api.js';
import { handleV3RunsApi } from './dashboard/v3-runs-api.js';
import { handleWorkflowSidebar } from './dashboard/workflow-sidebar-api.js';
import { handleOncallSidebar } from './dashboard/oncall-sidebar.js';
import { publishDashboardH5Presence } from './core/dashboard-h5-presence.js';
import {
  WORKFLOW_SIDEBAR_MEMBERSHIP_ROUTE,
  WorkflowSidebarMembershipCache,
  type WorkflowSidebarMembershipRequest,
  type WorkflowViewerMembership,
} from './core/workflow-sidebar-membership.js';
import {
  defaultRunsDir as v3RunsDir,
  liveV3TerminalPortForSession,
} from './workflows/v3/ops-projection.js';
import {
  verifyWorkflowDaemonIpcResponse,
  workflowDaemonIpcHeaders,
  WORKFLOW_DAEMON_IPC_ROUTE_PREFIX,
  type WorkflowDaemonIpcTarget,
} from './workflows/v3/daemon-ipc-auth.js';
import { dispatchTriggerRequest, handleDashboardTriggerApi, rejectActorOnDeniedTrigger } from './dashboard/trigger-api.js';
import {
  apiTokenAuthSessionId,
  handleDashboardApiTokensRoute,
  isApiTokenLive,
  parseApiTokenAuthSessionId,
  resolveApiTokenRequestGate,
  resolveApiTokenRequestGateAsync,
  resolveApiTokensPath,
} from './dashboard/api-tokens.js';
import { BOT_PROXY_ROUTES, handleDaemonProxyRoute, handleOncallImprovementProxy, type DaemonProxyDeps } from './dashboard/daemon-proxy-routes.js';
import { hasSchedulePreconditionMutation, isHostOwnerOnlyPluginManagementRoute } from './dashboard/host-owner-guards.js';
import { handleBotMemoryProxy } from './dashboard/bot-memory-proxy.js';
import { handleTriggerUserAuthProxy } from './dashboard/trigger-user-auth-api.js';
import { handleSchedulePersonalRunAuthorizationProxy } from './dashboard/schedule-personal-run-authorization-api.js';
import { handleSessionEnvRoute } from './dashboard/session-env-api.js';
import { handleHostFilesystemListRoute } from './dashboard/host-filesystem-api.js';
import { handleNativeSlashCommandsProxy } from './dashboard/native-slash-commands-proxy.js';
import { handleConnectorApi } from './dashboard/connector-api.js';
import { decisionBoardAccess, decisionBoardEntryRedirect, handleDecisionBoardApi } from './dashboard/decision-board-api.js';
import { sessionHistoryRedirect } from './core/session-history-route.js';
import { handleTaskRoutingApi } from './dashboard/task-routing-api.js';
import { handleSuperAgentApi } from './dashboard/superagent-api.js';
import { SUPERAGENT_EXTERNAL_INBOUND_ROUTE } from './core/superagent/service.js';

const superAgentMessagePreviewCache = new Map<string, string | null>();
const SUPERAGENT_PREVIEW_CACHE_MAX = 500;
function cacheSuperAgentMessagePreview(key: string, value: string | null): void {
  if (superAgentMessagePreviewCache.size >= SUPERAGENT_PREVIEW_CACHE_MAX) {
    const firstKey = superAgentMessagePreviewCache.keys().next().value;
    if (firstKey !== undefined) superAgentMessagePreviewCache.delete(firstKey);
  }
  superAgentMessagePreviewCache.set(key, value);
}
import { oneShotTitleAllowed } from './services/session-group-title.js';
import { handleAgentProfilesApi } from './dashboard/agent-profiles-api.js';
import {
  projectSessionEventForAudience,
  projectSessionsForAudience,
  redactGroupsForPublic,
  redactSchedulesForPublic,
  stripSchedulePreconditionMaterial,
  redactSettingsForPublic,
  sessionBoardAudienceFor,
} from './dashboard/public-redact.js';
import { attachSessionTaskStatus, includesSessionTaskStatus } from './dashboard/session-task-status-include.js';
import { handleWebhookRoute } from './dashboard/webhook-routes.js';
import { handleHostedLarkRoute } from './dashboard/hosted-lark-route.js';
import {
  handleLocalHostedEnrollmentRoute,
  handleLocalHostedRevertDirectRoute,
  handlePlatformHostedEnrollmentRoute,
} from './dashboard/hosted-enrollment-route.js';
import {
  HostedEnrollmentError,
  HostedEnrollmentService,
  requestHostedMachineClaim,
} from './im/lark/hosted/hosted-enrollment.js';
import { handleUsageAnalyticsApi } from './dashboard/usage-analytics-api.js';
import { canUseSubstituteRouteBot, handleSubstituteRoutesApi } from './dashboard/substitute-routes-api.js';
import { createUsageAnalytics } from './services/usage-analytics.js';
import { createLocalUsageCallerResolver } from './services/usage-caller-resolver.js';
import { handleFeedbackAnalyticsApi } from './dashboard/feedback-analytics-api.js';
import { handleFeedbackStorageApi } from './dashboard/feedback-storage-api.js';
import { handleBytedcliAuditApi } from './dashboard/bytedcli-audit-api.js';
import { handleBytedcliFailureReportsApi } from './dashboard/bytedcli-failure-reports-api.js';
import { localSessionHistoryAllowed, localHistoryResponsePermitted } from './dashboard/session-history-local.js';
import { handleBytedcliConfigApi } from './dashboard/bytedcli-config-api.js';
import { handleFeedbackExtensionApi } from './dashboard/feedback-extension-api.js';
import { getFeedbackStorage, closeFeedbackStorage } from './services/feedback-storage.js';
import { handleFederationApi } from './dashboard/federation-api.js';
import { buildFederatedRoster } from './services/federation-roster.js';
import { resolveLiveBotTransport } from './services/team-roster.js';
import { createBotDisplayNameLookup, readPersistedBotNameMap } from './services/bot-display-name.js';
import { handleFederationSpokeApi, syncAllMemberships, autoBindOwnerIfUnambiguous, type TeamSessionRowLike } from './dashboard/federation-spoke-api.js';
import type { TeamGroupCreateResult, TeamGroupOwnerTransferResult } from './dashboard/federated-group-core.js';
import {
  assertBotsJsonValidOrAbsent,
  BotOnboardingManager,
  isValidManualAppSecret,
  MANUAL_FEISHU_APP_ID_RE,
} from './dashboard/bot-onboarding.js';
import { FeishuLoginManager } from './dashboard/feishu-login.js';
import {
  createDashboardH5AuthController,
  DashboardSessionStore,
  resolveDashboardH5AuthConfig,
  dashboardH5LoginUsable,
  dashboardH5SessionPolicyAllows,
} from './dashboard/h5-auth.js';
import { PluginResultArtifactStore } from './core/plugins/mcp/result-artifact-store.js';
import { listLatestDiagnosticFiles } from './core/plugins/mcp/diagnostics-files.js';
import {
  handlePluginResultAccess,
  resolvePluginResultViewerIdentity,
} from './dashboard/plugin-result-access.js';
import { FileControlAuditSink } from './dashboard/control-audit.js';
import {
  TerminalControlManager,
  terminalControlTtlFromEnv,
} from './dashboard/terminal-control.js';
import {
  matchTerminalControlRoute,
  resolveTerminalControlAction,
} from './dashboard/terminal-control-route.js';
import { PreviewInteractionManager } from './dashboard/preview-interaction.js';
import { createPreviewGuardPage } from './dashboard/preview-guard-page.js';
import { handleWorkbenchDoctor } from './dashboard/workbench-doctor.js';
import {
  handleWorkbenchTicketRedemption,
  revokeWorkbenchTicketsOutsideGeneration,
  workbenchTicketGeneration,
} from './dashboard/workbench-ticket.js';
import { handleWorkbenchStandingLink } from './dashboard/standing-link.js';
import { createTerminalFrontProxy, parseTerminalFrontPath } from './dashboard/terminal-front-proxy.js';
import { signPersonalOwnerDmProof, signTerminalWakeProof, verifyPersonalOwnerDmProof } from './core/terminal-control-grant.js';
import {
  centralViewLinkPath,
  mintTerminalViewCapability,
  terminalViewCapabilityAuthSession,
  terminalViewForwardProof,
  upstreamWorkerViewGeneration,
} from './dashboard/terminal-view-capability.js';
import {
  CLI_SELECT_OPTIONS,
  resolveCliSelection,
  isTtadkWrapper,
  ttadkAcceptsModel,
  TTADK_DEFAULT_MODEL,
  TTADK_MODEL_SUGGESTIONS,
} from './setup/cli-selection.js';
import {
  staticModelChoices,
  isKnownSelectionKey,
  buildModelChoicesResponse,
} from './services/model-catalog.js';
import { cliAvailabilityResponse } from './dashboard/cli-availability-request.js';
import {
  dashboardHostProbeBaseEnv,
  dashboardModelCatalogProbeOptions,
  modelCatalogProbeContext,
  resolveDashboardProbeBotConfig,
} from './dashboard/model-catalog-request.js';
import { loadCodexServiceTierCatalog } from './services/codex-service-tier-catalog.js';
import { checkCliAvailability, preliminaryCliAvailability } from './setup/cli-availability.js';
import { validateNewBotWorkingDir } from './core/working-dir.js';
import { invalidWorkingDirs } from './utils/working-dir.js';
import { applyGlobalSessionEnvOps, assertGlobalConfigReadable, isWorkflowFeatureEnabled, workflowNodeExecutorMode, globalConfigPath, ignoredScheduleBotGrantCount, invalidateGlobalConfigCache, isRemoteAccessEnabled, mergeDashboardConfig, readBuiltinCodexUpdateSource, readGlobalConfig, updateGlobalConfigBlock, type MaintenanceConfig, type PersonalSubstituteGlobalConfig, type RepoPickerMode, type ScheduleBotGrant, type WhiteboardConfig, type SessionCleanupHours } from './global-config.js';
import { personalSubstituteRevision } from './core/personal-substitute-revision.js';
import { migratePersonalSubstitute, defaultPersonalSubstituteMigrationDeps } from './services/personal-substitute-migration.js';
import { DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI, DEFAULT_NATIVE_P2P_REACTION_EMOJI, DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE, DEFAULT_PERSONAL_SUBSTITUTE_REPLY_FORMAT, effectivePersonalSubstituteTriggerPrefixes, personalSubstituteTransport } from './core/personal-substitute-config.js';
import { resolveGuestToolPolicy, type ResolvedGuestToolPolicy } from './core/guest-tool-policy.js';
import { guestGuardSupport } from './core/guest-guard/support.js';
import { substituteReadOnlySupportReason } from './core/substitute-mode-policy.js';
import { validatePersonalSubstituteTargetBot } from './core/personal-substitute-target-policy.js';
import { resolveOAuthRedirectBase, type OAuthRedirectBaseSource } from './utils/oauth-redirect.js';
import { hostLocalTimeZone, scheduleTimeZone } from './utils/timezone.js';
import {
  buildDashboardUrls,
  buildPlatformDashboardLoginUrl,
  workbenchEntryUrl,
  type DashboardUrls,
} from './core/dashboard-url.js';
import { WORKBENCH_DOCK_IMMERSIVE_HASH, WORKBENCH_IMMERSIVE_HASH } from './core/workbench-shell.js';
import { resolveBotmuxDataDir } from './core/data-dir.js';
import { coordinationModeIsPrimary, initializeDurableCoordinationRuntime } from './services/durable-coordination-runtime.js';
import { createDurableConfigCoordinator } from './services/durable-config-coordinator.js';
import {
  createDurableTerminalRoutePublisher,
  createDurableTerminalRouteRegistry,
  durableTerminalRoutePort,
} from './services/durable-terminal-route.js';
import {
  runDurableConfigMutation,
  setDurableConfigCoordinator,
} from './services/durable-config-mutation.js';
import { sessionWriteOriginAllowed } from './dashboard/session-write-origin.js';
import { defaultAgentProfilesPath, readAgentProfiles } from './dashboard/agent-profiles-store.js';
import type { AgentProfilesDoc } from './dashboard/agent-profiles-model.js';
import { resolveSessionPromptScope, handleSessionPromptInjectionBulkRoute } from './dashboard/session-prompt-injection.js';
import { parseCloseResidual, type ParsedCloseResidual } from './core/close-residual.js';
import { dashboardSecretPath } from './core/dashboard-secret.js';
import type { WorkspaceMetadata } from './core/workspace-metadata.js';
import { deleteWhiteboard, listWhiteboards, readWhiteboard, whiteboardEnabled } from './services/whiteboard-store.js';
import { isLocalDevInstall, botmuxVersionAt, diskVersionAt, botmuxCliEntryAt, botmuxInstallRoot, bakedBinaryVersion } from './utils/install-info.js';
import { formatRunningDaemonsRestartSummary } from './utils/daemon-version-display.js';
import {
  checkNode,
  detectBotmuxInstalls,
  resolveCurrentVersion,
  resolveCurrentVersionAt,
  invalidateResolveCurrentVersionCache,
} from './utils/install-diagnostics.js';
import {
  fetchLatestVersion,
  fetchReleaseLatestVersion,
  fetchReleasesSince,
  fetchRollbackVersions,
  compareVersions,
  isCanonicalStableVersion,
  parseUpdateTarget,
  isNewerVersion,
  mirrorFallbackRetryMs,
  type ChangelogResult,
  type RollbackVersionsResult,
  type UpdateVersionSource,
} from './core/update-check.js';
import { GITHUB_REPO } from './core/restart-report.js';
import { DEFAULT_OVERLOAD_THRESHOLDS } from './core/host-overload-alert.js';
import { spawnDetachedRestart, globalInstallUpdateLockTarget, verifyBinaryRestartTarget } from './core/maintenance.js';
import {
  resolveLocalDevCheckoutDir,
  resolveLocalDevRestartTarget,
  isGitWorktree,
  gitPorcelainStatus,
  gitHeadSha,
  localDevUpdateSteps,
} from './utils/local-dev-update.js';
import {
  detectGlobalInstallManager,
  formatGlobalInstallCommand,
  resolveGlobalInstallPlan,
  tryResolveGlobalInstallPlan,
  isAutoUpdateSupportedInstall,
  withGlobalInstallRegistry,
  UnsupportedGlobalInstallError,
  type GlobalInstallPlan,
} from './utils/global-install.js';
import {
  filterCliRuntimeUpdateEntriesForTargets,
  listCliRuntimeUpdateEntries,
  selectCodexRuntimeUpdateTargets,
} from './core/cli-runtime-update.js';
import {
  claimRestartLease,
  clearRestartIntent,
  clearRestartLease,
  clearRestartLeaseLocked,
  hasActiveRestartLease,
  writeManualIntentIfAbsent,
  writeRestartIntent,
} from './services/restart-intent-store.js';
import { withFileLock, FileLockTimeoutError } from './utils/file-lock.js';
// Host children the dashboard forks (start/stop-bot, global install). They live
// in their own module because every one of them must run on a REDACTED env —
// see dashboard/managed-spawn.ts.
import { runGlobalInstall, runLocalDevStep, spawnStartBotLive, spawnStopBotLive, installDshProfileDeps } from './dashboard/managed-spawn.js';
import { LocalDevForceUpdates } from './utils/local-dev-force-update.js';
import { SourceReleaseInstall } from './core/source-release-install.js';
import {
  applySettingsWrite,
  defaultSettingsWriteApplierDeps,
  hasHostOwnerOnlySettingsKey,
  hasResolvedCodexNotifierRecipient,
  resolveCodexNotifierRecipientView,
  resolveGroupCreationSettings,
} from './dashboard/settings-write-applier.js';
import { createAutoUpdateSupportResolver } from './dashboard/auto-update-support.js';
import {
  addBotsToGroup,
  bindOncall,
  disbandGroup,
  leaveGroup,
  renameGroup,
  setPinStreamingCardForGroup,
  setDefaultModelsForGroup,
  setSerialInputForGroup,
  setCardModeForGroup,
  setIdleCloseForGroup,
  setReplyModeForGroup,
  setGroupChatPolicyForGroup,
  getChatModeForGroup,
  unbindOncall,
  type GroupsActionDeps,
  type HandlerResult as GroupsHandlerResult,
} from './dashboard/groups-action-helpers.js';
import { getProjectGroupMode, putProjectGroupMode, summarizeProjectRuntime } from './dashboard/project-group-mode-api.js';
import { createDaemonInternalApi } from './dashboard/daemon-internal-api.js';
import { listGroupCollaborationModes } from './services/group-collaboration-mode-store.js';
import { listProjectGroups, type ProjectGroupState } from './services/project-group-store.js';
import { resolveProjectProgressCardConfig } from './services/project-progress-card-config.js';
import { listTeamReports, readTeamBoard, setTeamBoardEntry } from './services/team-board-store.js';
import type { CliId } from './adapters/cli/types.js';
import { ALL_CLI_IDS, CLI_ALIASES, cliAdapterHasReliableTurnTerminal, createCliAdapterSync, rawCliExecutable, resolveCommandEntry } from './adapters/cli/registry.js';
import { resolveSessionEnv } from './core/session-env-resolve.js';
import { createDashboardExecutableResolver, resolveDashboardRuntimeUpdateTargets } from './dashboard/cli-executable-resolver.js';
import type { ConnectorDefinition } from './services/connector-store.js';
import {
  buildSkillInstallAuditSummary,
  installLocalSkillCopiesAsync,
  installLocalSkillLinks,
  MAX_SKILL_CONTENT_BYTES,
  MAX_SKILL_CONTENT_REQUEST_BYTES,
  readInstalledSkillContent,
  readSkillRegistry,
  recoverLocalSkillCopyTransactions,
  removeInstalledSkill,
  removeInstalledSkills,
  saveInstalledSkillContent,
  sweepStoreTrash,
  updateInstalledSkillAsync,
} from './services/skill-registry-store.js';
import { readSkillPackRegistry } from './services/skill-pack-store.js';
import { dashboardSessionActionTimeoutMs, type DashboardSessionAction } from './dashboard/session-action-timeout.js';
import { loopbackFetch } from './core/loopback-fetch.js';
import {
  cloneSkillPack,
  createSkillPack,
  deleteSkillPack,
  getSkillPack,
  listSkillPacks,
  updateSkillPack,
  SkillPackStoreError,
} from './services/skill-pack-store.js';
import { redactGitUrlCredentials } from './core/skills/sources.js';
import {
  enrichPackForDashboard,
  enrichPacksForDashboard,
  sanitizeSkillForDashboard,
} from './dashboard/skill-pack-response.js';
import { BotConfigNotFoundError, effectiveDefaultWorkingDir, getBot, getLoadedConfigPath, loadBotConfigs, loadBotConfigsCached, parseBotConfigsFromText, readBotConfigSnapshot as readBotDefaultsConfigSnapshot, type BotConfigSnapshot as BotDefaultsConfigSnapshot, type BotConfig, type SubstituteTarget, type VcMeetingAgentConfig } from './bot-registry.js';
import { peekDeploymentIdentity } from './services/deployment-identity.js';
import { botPersonalSubstituteOwnerTarget, deploymentPersonalSubstituteOwnerTarget } from './dashboard/personal-substitute-owner-defaults.js';
import { findRetiredCliBots, retiredCli } from './adapters/cli/retired-cli.js';
import {
  findQuotaFallbackCycles,
  isQuotaFallbackTargetEligible,
  normalizeQuotaFallbackBotConfig,
  type QuotaFallbackBotConfig,
} from './services/quota-fallback.js';
import { addChatToFeedGroup, createFeedGroup, FEED_GROUP_SCOPES, FeedGroupApiError, isFeedGroupUserAuthError, listFeedGroups } from './dashboard/feed-groups.js';
import { consumeDashboardOAuthCallback } from './dashboard/oauth-callback-consumer.js';
import { generateAuthUrl, handleCallbackUrl, handleCallbackUrlDetailed, isCallbackUrl, callbackOrigin } from './utils/user-token.js';
import { answerOAuthLoopbackCallback, dashboardOAuthCallbackBody } from './utils/oauth-loopback-page.js';
import { findEntryIndex, readRawConfig, requireConfigPath, rmwBotEntry, writeRawConfigAtomic } from './services/config-store.js';
import {
  emitCodexNotifierOutboxItem,
  installCodexNotifierHook,
  isCodexNotifierWorkerStateFresh,
  isCodexNotifierHookInstalled,
  listCodexNotifierOutbox,
  readCodexNotifierWorkerState,
  resolveCodexNotifierConfig,
  runCodexSideConversationMonitor,
  runCodexNotifierWorkerSupervisor,
} from './features/codex-notifier/index.js';
import type { BotSkillPolicy, SkillPack, SkillPackage, SkillSelector } from './core/skills/types.js';
import { discoverNativeCliSkillGroups } from './core/skills/discovery.js';
import { analyzeSkillReferences, packsContainingSkill, type SkillReferenceBot, type SkillReferenceSummary } from './core/skills/references.js';
import { discoverDashboardSkills, installDashboardSkill, parseDashboardSkillInstallRequest, parseInstallLocalLinksMode, parseInstallLocalLinksSources, MAX_LOCAL_LINK_SOURCES } from './dashboard/skill-install-request.js';
import { botDefaultsPayload, botStatusPayload, botSummaryPayload, brandMapByAppId, mergeBotOncallFields, sparseOverridesFromRawBotConfig, withConfiguredCliId, type ConfiguredBotAgentFields } from './dashboard/bot-payload.js';
import {
  handleVcMeetingConsumerProfilesGet,
  handleVcMeetingConsumerProfilesPut,
  type VcMeetingConsumerProfilesApiDeps,
} from './dashboard/vc-consumer-profiles-api.js';
import { evaluateVcMeetingConsumerIsolation } from './services/vc-meeting-consumer-isolation.js';
import { resolvePairedSpawnBackendType } from './core/persistent-backend.js';
import {
  readVcMeetingSharedConsumerCatalogSnapshot,
  updateVcMeetingSharedConsumerCatalog,
} from './services/vc-meeting-shared-consumer-catalog-store.js';
import { isValidRoleProfileId } from './services/role-profile-store.js';
import { mergeSafeInsightOverviews } from './services/insight/report.js';
import type { SafeInsightOverview } from './services/insight/types.js';
import {
  readPlatformBinding,
  readPlatformBindings,
  readPlatformBindingByUrl,
  addPendingPlatformRemoval,
  addPendingPlatformRemovals,
  removePendingPlatformRemoval,
  readPendingPlatformRemovals,
  removePlatformBinding,
  onPlatformBindingAuthScopeChange,
  platformBindingAuthScopeOrigin,
  type PlatformBinding,
} from './platform/binding.js';
import { startPlatformTunnelClient, type PlatformTeamSyncMessage } from './platform/tunnel-client.js';
import { createPlatformOAuthRedirectRepairTrigger } from './platform/oauth-redirect-repair.js';
import { readPlatformBotsInfo } from './platform/bots-info.js';
import { probeLarkCapabilities } from './platform/lark-capabilities-client.js';
import {
  handlePersonalSubstitutePlatformStatusApi,
  validatePersonalSubstitutePlatformConfig,
} from './dashboard/personal-substitute-platform-api.js';
import {
  handlePersonalSubstitutePrivateBotP2pApi,
} from './dashboard/personal-substitute-private-bot-p2p-api.js';
import {
  handleNativeOwnerSendDashboardRoutes,
} from './dashboard/native-owner-send-api.js';
import { NativeOwnerSendProbeCoordinator } from './core/native-owner-send-probe.js';
import { PlatformTunnelSupervisor } from './platform/tunnel-supervisor.js';
import {
  HostedTunnelStateReporter,
  hostedTunnelStateTargets,
} from './platform/hosted-tunnel-state-reporter.js';
import { HOSTED_LARK_TUNNEL_STATE_IPC_PATH } from './im/lark/hosted/tunnel-state.js';
import { platformTunnelIdentityForPeer } from './platform/tunnel-peers.js';
import { onPlatformClientDefaultsChange } from './platform/client-defaults.js';
import { dashboardScheduleWriteHeaders } from './core/dashboard-schedule-creator.js';
import { messageListenerWriteHeaders } from './services/message-listener-identity.js';
import { handleWorkflowInitiatorApi, workflowInitiatorPreGateDenial } from './dashboard/workflow-initiator-api.js';
import { handleWorkflowDraftsApi, handleWorkflowOrchestratorBotsApi, handleWorkflowProjectsApi, workflowOrchestratorBotOptions } from './dashboard/workflow-drafts-api.js';
import { recentModelFailures } from './workflows/v3/draft-store.js';
import { handleWorkflowLibraryApi } from './dashboard/workflow-library-api.js';
import {
  applyPlatformTeamSync,
  clearPlatformTeamSync,
  getPlatformTeamSyncOwner,
  getPlatformTeamSyncRev,
} from './services/platform-team-store.js';
import { cleanupIdleSessions, parseIdleCleanupHours } from './dashboard/session-cleanup.js';
import { startAutoCleanup, stopAutoCleanup, resolveCleanupHours, resolveCleanupIntervalMs } from './dashboard/auto-cleanup.js';
import {
  compatMachineIdForAuthenticatedRequest,
  handleDesktopCompat,
} from './dashboard/compat.js';
import { serveMissingDashboardChunk } from './dashboard/stale-chunk-http.js';
import { aggregateRoleBatch, parseRoleBatchTargets } from './dashboard/roles-batch.js';
import { automateOpenPlatformSetup, withOpenPlatformAppLock, vcListenerEventGateError } from './setup/open-platform-automation.js';
import { approvalAutomationOptionsForBot, mergeApprovalDeferredScopeBuckets, persistNewApprovalDeferredScopes } from './services/approval-deferred-scopes-store.js';
import { buildApprovalConsoleUrl } from './setup/approval-scope-resolver.js';
import { repairOpenPlatformRedirects } from './setup/open-platform-redirect-repair.js';
import { checkVcMeetingPreflightScopes } from './setup/verify-permissions.js';
import { deriveCreateGroupName, selectCreateSessionTargets } from './core/session-create.js';
import { DASHBOARD_IMAGE_JSON_LIMIT, parseDashboardImageUploads } from './core/dashboard-images.js';
import { checkLarkCliVersion, getLarkCliVersionSnapshot, MIN_LARK_CLI_VERSION_FOR_VC_BOT } from './vc-agent/polling-source.js';
import { normalizeBrand } from './im/lark/lark-runtime-hosts.js';
import {
  classifyLarkRequestError,
  createLarkRequestExecutor,
  credentialPreparationError,
  larkRequestIdentityFromBot,
} from './im/lark/hosted/request-executor.js';
import { syncHostedOAuthTransport } from './im/lark/hosted/hosted-oauth-client.js';
import { reconcileDashboardH5OAuthAuthority } from './dashboard/h5-oauth-authority.js';
import { buildResourceMonitorDaemonSeeds, createResourceMonitorService, handleResourceMonitorApi, toResourceMonitorSessionSeed } from './dashboard/resource-monitor-service.js';
import { handleReplicaPoolApi } from './dashboard/replica-pool-api.js';
import {
  handleClusterObservabilityApi,
  handleReplicaReadinessProbe,
} from './dashboard/cluster-observability-api.js';
import { handleCognitionObservabilityApi } from './dashboard/cognition-observability-api.js';
import { createReplicaReadinessProbe } from './services/durable-cluster-observability.js';
import {
  createDurableReplicaPoolRegistry,
  DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS,
  DURABLE_REPLICA_TTL_DEFAULT_MS,
  durableReplicaPoolEnvConfig,
  resolveReplicaIdFromEnv,
} from './services/durable-replica-pool.js';
import { startDurableHostReplicaHeartbeat } from './services/durable-replica-pool-runtime.js';
import {
  createDurablePeerEndpointRegistry,
  resolvePeerForwardEnvConfig,
  startDurablePeerEndpointHeartbeat,
} from './services/durable-peer-endpoint.js';
import { createPeerTriggerForwardHandler } from './services/durable-peer-forward.js';
import { createTriggerPeerRouter, type TriggerPeerRouterDeps } from './dashboard/trigger-peer-routing.js';
import {
  createDurableDashboardSessionSync,
  type DurableDashboardSessionSync,
} from './services/durable-dashboard-session.js';
import { startDurableAuxiliaryGcRuntime } from './services/durable-auxiliary-gc.js';
import {
  createDurableSessionRetentionOwnerId,
  resolveDurableSessionRetentionConfig,
  startDurableSessionRetentionRuntime,
} from './services/durable-session-retention.js';
import {
  createDurableQueueRetentionOwnerId,
  resolveDurableQueueRetentionConfig,
  startDurableQueueRetentionRuntime,
} from './services/durable-queue-retention.js';
import { createDurableWebhookIdempotency } from './services/durable-webhook-idempotency.js';
import {
  createDurableApiTokenStore,
  migrateLocalApiTokensIntoDurable,
  type DurableApiTokenStore,
} from './services/durable-api-token-store.js';
import { readPluginRegistry } from './services/plugin-registry-store.js';
import { pluginRuntimeDir, resolvePluginPath } from './core/plugins/paths.js';
import { isValidPluginId, normalizePluginIdList } from './core/plugins/ids.js';
import { listPluginServiceStatus, startPluginServices, stopPluginServices } from './core/plugins/service-manager.js';
import { materializePlugin } from './core/plugins/materializer.js';
import { resolveEffectivePluginIds, updateBotPluginOverride } from './core/plugins/effective.js';
import { assertPluginBindingTransition, describePluginDependencyError } from './core/plugins/dependencies.js';
import { inspectGatewayEntry } from './core/plugins/mcp/gateway-installer.js';
import { readPluginCognitionTelemetryToken, readPluginWebhookToken } from './core/plugins/card-actions/auth.js';
import { resolveRunningPluginServiceTarget } from './core/plugins/webhooks/service-target.js';
import type { InstalledPluginRecord, PluginDashboardEntry } from './core/plugins/types.js';
import { createPluginWebhookRouteHandler, earlyGuardPluginProxyRequest } from './dashboard/plugin-webhook-routes.js';
import { createPluginServiceProxyHandler } from './dashboard/plugin-service-proxy.js';
import { listPluginDashboardSummaries } from './core/plugins/dashboard-summary.js';
import { handlePluginDashboardSummaryApi } from './dashboard/plugin-dashboard-summary-api.js';
import { handleDashboardImUserBridgeHttp } from './dashboard/im-user-bridge-api.js';
import { fetchDaemonIpc } from './core/daemon-ipc-auth.js';
import { daemonIpcReadCache } from './core/daemon-read-cache.js';
import { createLazyTopicLinkBackfill } from './dashboard/lazy-topic-link-backfill.js';
import {
  buildDashboardSummary,
  parseDashboardSummaryRows,
} from './dashboard/dashboard-summary.js';
import { createDashboardSummaryEndpoint } from './dashboard/dashboard-summary-endpoint.js';
import {
  createDashboardAutostartController,
  DashboardAutostartError,
  dashboardAutostartErrorStatus,
  parseAutostartWrite,
} from './dashboard/autostart-api.js';
import { scrubWorkflowWorkerEnv } from './utils/child-env.js';
import { DashboardUpdateOperations, validUpdateOperationId, type DashboardUpdateResponse } from './dashboard/update-operations.js';

// The dashboard is an independent long-lived PM2 app and can be resurrected
// from a stale dump.pm2 without passing through cli.ts pm2Env(). Its start/stop
// and detached-restart children inherit process.env, so a leaked workflow
// marker would make those CLI commands fail at the workflow safety gate before
// they can reach their own cleanup boundary.
scrubWorkflowWorkerEnv(process.env);

const SECRET_PATH = dashboardSecretPath();
const TOKEN_PATH = join(homedir(), '.botmux', '.dashboard-token');
const API_TOKENS_PATH = resolveApiTokensPath(join(homedir(), '.botmux'));
const AUTOSTART_CONFIG_DIR = join(homedir(), '.botmux');
const dashboardAutostart = createDashboardAutostartController({
  opts: {
    pkgRoot: botmuxInstallRoot(),
    configDir: AUTOSTART_CONFIG_DIR,
    logDir: join(AUTOSTART_CONFIG_DIR, 'logs'),
  },
});
/** Per-daemon budget for the cross-daemon insight overview fan-out — bounds
 *  aggregate latency when one daemon's insight parse is slow or hung. */
const INSIGHT_FANOUT_TIMEOUT_MS = 10_000;
/** One stalled bot must not hold the whole Bot Defaults roster until the HTTP
 * agent's much longer socket timeout. Other rows still render from live registry
 * and bots.json fallbacks through botDefaultsPayload. */
const BOT_DEFAULTS_IPC_TIMEOUT_MS = 1_500;
// Role profiles are local file reads, not Lark calls. Allow genuinely slow but
// healthy nodes well beyond the oncall budget while keeping a hung daemon from
// holding the aggregate forever.
const ROLE_PROFILE_IPC_TIMEOUT_MS = 5_000;
const BOTS_JSON_PATH = resolveBotsConfigFile();
const queryDashboardUsage = createUsageAnalytics(undefined, {
  resolveCaller: createLocalUsageCallerResolver(),
});
const REGISTRY_DIR = join(resolveBotmuxDataDir(), 'dashboard-daemons');
// The dashboard probes upward if its configured port is busy (e.g. a second
// botmux instance on this host). The actually-bound port is persisted here so
// the `botmux dashboard` CLI can reach /__cli/current, /__cli/ensure, and
// /__cli/rotate without guessing.
const PORT_PATH = join(homedir(), '.botmux', '.dashboard-port');

function loadOrCreateSecret(): string {
  let existing: string | null;
  try {
    existing = loadDashboardSecret(SECRET_PATH);
  } catch (e) {
    logger.error(`[dashboard] Failed to read dashboard secret at ${SECRET_PATH}: ${(e as Error).message}`);
    process.exit(1);
  }
  if (existing) return existing;

  const existed = existsSync(SECRET_PATH);
  try {
    const secret = loadOrCreateDashboardSecret(SECRET_PATH);
    logger.info(`[dashboard] ${existed ? 'Regenerated empty' : 'Generated'} dashboard secret at ${SECRET_PATH}`);
    return secret;
  } catch (e) {
    logger.error(`[dashboard] Failed to create dashboard secret at ${SECRET_PATH}: ${(e as Error).message}`);
    process.exit(1);
  }
}

// The persisted file is the active-token authority. Reading it at each use
// keeps multiple dashboard processes coherent: first creation converges under
// a file lock, and an explicit rotation is observed by every process without a
// restart. `/__cli/current` remains a strictly read-only probe.
function currentDashboardToken(): string | null {
  try {
    return loadPersistedToken(TOKEN_PATH);
  } catch (error) {
    logger.warn(`[dashboard] Failed to read token from ${TOKEN_PATH}: ${(error as Error).message}`);
    return null;
  }
}

// The port we actually bound (may differ from config.dashboard.port after an
// EADDRINUSE probe). Used for token-bearing URLs and persisted for the CLI.
let boundDashboardPort = config.dashboard.port;

const SECRET = loadOrCreateSecret();

const dashboardControlAudit = new FileControlAuditSink();
const dashboardH5AuthConfig = resolveDashboardH5AuthConfig();
// H5 login runs in the Dashboard process, not in the selected bot daemon.
// Seed its process-local registry and persistent hosted tombstone through the
// same authority path used by every route/exchange.
if (dashboardH5AuthConfig.appId) {
  reconcileDashboardH5OAuthAuthority({
    appId: dashboardH5AuthConfig.appId,
    loadConfigs: loadBotConfigs,
  });
}
const dashboardSessions = new DashboardSessionStore({
  ttlMs: dashboardH5AuthConfig.sessionTtlMs,
  acceptIdentity: identity => dashboardH5SessionPolicyAllows(dashboardH5AuthConfig, identity),
});
let durableDashboardSessionSync: DurableDashboardSessionSync | undefined;
let durableApiTokenStore: DurableApiTokenStore | undefined;
const dashboardH5Auth = createDashboardH5AuthController({
  config: dashboardH5AuthConfig,
  sessions: dashboardSessions,
  audit: dashboardControlAudit,
  sessionSync: () => durableDashboardSessionSync,
  loadConfigs: loadBotConfigs,
});
const pluginResultArtifacts = new PluginResultArtifactStore({ dataDir: resolveBotmuxDataDir() });
const workflowSidebarMembership = new WorkflowSidebarMembershipCache();
const WORKFLOW_SIDEBAR_MEMBERSHIP_ASK_TIMEOUT_MS = 10_000;

/** Ask the run's main bot daemon (its own app) whether the viewer is in the
 *  run's chat. Offline daemon / any error → unavailable (the sidebar denies). */
async function askWorkflowSidebarMembership(
  mainLarkAppId: string,
  request: WorkflowSidebarMembershipRequest,
): Promise<WorkflowViewerMembership> {
  try {
    const response = await proxyToDaemon(mainLarkAppId, WORKFLOW_SIDEBAR_MEMBERSHIP_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: request.chatId, ...request.principal }),
      // The daemon makes up to one contact call plus the chat's member pages.
      signal: AbortSignal.timeout(WORKFLOW_SIDEBAR_MEMBERSHIP_ASK_TIMEOUT_MS),
    });
    if (!response.ok) return 'unavailable';
    const body = await response.json().catch(() => null) as { ok?: unknown; member?: unknown } | null;
    if (body?.ok !== true || typeof body.member !== 'boolean') return 'unavailable';
    return body.member ? 'member' : 'not_member';
  } catch {
    return 'unavailable';
  }
}
try {
  pluginResultArtifacts.sweepExpired();
} catch (error) {
  logger.warn(`[dashboard] Failed to sweep expired plugin results: ${(error as Error).message}`);
}
const wecom = new WecomDashboard({
  secret: SECRET,
  audit: dashboardControlAudit,
  resolveActor: dashboardRequestIdentity,
  isAuthSessionLive: terminalAuthSessionLive,
  dashboardPort: () => boundDashboardPort,
});
const terminalControl = new TerminalControlManager({
  secret: SECRET,
  audit: dashboardControlAudit,
  ttlMs: terminalControlTtlFromEnv(),
});
const previewInteraction = new PreviewInteractionManager({ audit: dashboardControlAudit });

function legacyDashboardAuthSessionId(token: string): string {
  return createHmac('sha256', SECRET)
    .update('botmux-legacy-dashboard-session-id-v1\0')
    .update(token)
    .digest('base64url');
}

/** Stable per-machine scope for platform-dashboard actors. Shared between
 * identity resolution and the read-capability liveness check so the two can
 * never drift apart on the authSessionId format. */
function platformDashboardActorScope(machineId: string, platformUrl?: string): string {
  const hmac = createHmac('sha256', SECRET)
    .update('botmux-platform-dashboard-actor-v1\0')
    .update(machineId);
  if (platformUrl) hmac.update('\0').update(platformUrl);
  return hmac.digest('base64url');
}

/** Null is an explicit untrusted-store state, never an empty revocation set. */
function readPendingRemovalsForIdentity(): ReturnType<typeof readPendingPlatformRemovals> | null {
  try { return readPendingPlatformRemovals(); } catch { return null; }
}

/**
 * P1-5 liveness for a bound terminal read capability: `false` means the auth
 * session it was minted under is over (H5 logout/expiry, dashboard token
 * rotation, platform unbind), so the front proxy refuses the capability even
 * though its signature/expiry would still verify at the worker.
 */
const revokedLegacyPlatformAuthSessions = new Set<string>();

function terminalAuthSessionLive(authSessionId: string): boolean {
  if (dashboardSessions.isRevoked(authSessionId)) return false;
  if (revokedLegacyPlatformAuthSessions.has(authSessionId)) return false;
  const apiTokenId = parseApiTokenAuthSessionId(authSessionId);
  if (apiTokenId) {
    return durableApiTokenStore
      ? durableApiTokenStore.isCachedTokenLive(apiTokenId)
      : isApiTokenLive(apiTokenId, { tokensPath: API_TOKENS_PATH });
  }
  if (dashboardSessions.liveAuthSession(authSessionId)) return true;
  const activeToken = currentDashboardToken();
  if (activeToken && authSessionId === legacyDashboardAuthSessionId(activeToken)) return true;
  return isPlatformDashboardAuthSessionLiveForBindings({
    authSessionId,
    bindings: readPlatformBindings(),
    pendingRemovals: readPendingRemovalsForIdentity(),
    platformActorScope: platformDashboardActorScope,
  });
}

/** P1-8：预览内容凭据所属的认证会话（校验失败 → null，不予绑定）。 */
function previewContentCapabilityAuthSession(capability: string, sessionId: string): string | null {
  const verified = verifyPreviewContentCapability(SECRET, capability, sessionId);
  return verified.ok ? verified.claims.authSessionId : null;
}

/**
 * 「本机直连免 token」开关（`dashboard.trustLocalPeer`，默认关）。
 * `~/.botmux/config.json` 里由 Dashboard 设置页写入的值优先；缺省回落到
 * config.ts 的环境变量默认（`BOTMUX_DASHBOARD_TRUST_LOCAL_PEER`，默认 false）。
 * 每次请求现读全局配置，设置页翻转后无需重启 dashboard。
 */
function dashboardTrustLocalPeerEnabled(): boolean {
  return readGlobalConfig().dashboard?.trustLocalPeer ?? config.dashboard.trustLocalPeer;
}

/**
 * The single passwordless-local admission decision for HTTP and WS. Only the
 * raw socket peer and raw Host participate; forwarded/public hostnames are not
 * part of this trust signal. Main HTTP requests compute this once and pass the
 * same boolean to identity resolution and the request gate.
 */
function dashboardLocalPeerRequestAllowed(req: IncomingMessage): boolean {
  return localPeerRequestAllowed(
    dashboardTrustLocalPeerEnabled(),
    req.socket.remoteAddress,
    req.headers.host,
  );
}

/** P1-7：身份判定只此一处（legacy > 平台角色 > H5），门禁选择也只读它的结论。 */
function dashboardRequestIdentity(
  req: IncomingMessage,
  localPeer = dashboardLocalPeerRequestAllowed(req),
): DashboardRequestIdentity | null {
  const peer = platformTunnelIdentityForPeer(req.socket);
  const bindings = readPlatformBindings();
  // A data stream may outlive its control socket, and a remote-unbound delete
  // may keep failing while the row (and the durable pending record) remains.
  // The extracted resolver fails closed for a bridge whose binding is gone or
  // whose exact identity is pending revocation; the decision is unit-tested.
  const resolution = resolvePlatformRequestBinding({
    peer,
    bindings,
    pendingRemovals: readPendingRemovalsForIdentity(),
    primary: readPlatformBinding(),
  });
  if (!resolution.trusted) return null;
  const platformBinding = resolution.binding;
  return resolveDashboardIdentity({
    legacyCookie: parseCookie(req.headers.cookie),
    // The persisted file is the active-token authority (currentDashboardToken);
    // there is no module-level mirror to compare against any more.
    activeToken: currentDashboardToken(),
    roleHeader: req.headers['x-botmux-role'],
    actorHeader: req.headers['x-botmux-actor'],
    scopesHeader: req.headers['x-botmux-scopes'],
    platformMachineId: platformBinding?.machineId ?? null,
    platformUrl: resolution.authScopePlatformUrl ?? platformBinding?.platformUrl ?? null,
    platformActorScope: platformDashboardActorScope,
    legacyAuthSessionId: legacyDashboardAuthSessionId,
    h5: dashboardH5Auth.resolve(req),
    // 本机直连免 token 是默认关的信任面扩张：只有开关显式开启、TCP 对端与
    // 原始 Host 都明确指向本机时，才合成 legacy owner。主 HTTP 入口把同一份
    // 判定结果同时交给身份与 gate；其它 HTTP/WS 调用方由默认参数现算。
    localPeer,
  });
}

/** P1-8：authSession → 已建立的长连接（/events SSE、Preview SSE/长响应、
 *  Preview WS）。身份一结束就遍历关闭，不等对端自己断。 */
const authSessionConnections = new AuthSessionConnectionRegistry();
/** P1-11：控制类端点的一次性 CSRF 票据（页面加载现签、绑定认证会话）。 */
const controlCsrfTokens = new ControlCsrfTokens();

/**
 * 身份结束的统一收口：H5 logout/到期、legacy token rotate、平台解绑三条来源都
 * 走这里，少走一条就等于留一扇后窗（P1-5 关写租约/读 socket，P1-8 关其余长连接，
 * P1-11 作废该会话签出的 CSRF 票据）。
 */
function endDashboardAuthSession(authSessionId: string): void {
  const apiTokenId = parseApiTokenAuthSessionId(authSessionId);
  if (apiTokenId) {
    durableApiTokenStore?.markRevokedLocally(apiTokenId);
  }
  terminalControl.releaseByAuthSession(authSessionId);
  wecom.releaseAuthSession(authSessionId);
  previewInteraction.relockAuthSession(authSessionId);
  authSessionConnections.closeAuthSession(authSessionId);
  controlCsrfTokens.revokeAuthSession(authSessionId);
}

/** Revoke exactly the removed machine scope; sibling platform sessions stay live. */
function revokeRemovedPlatformBinding(binding: PlatformBinding): void {
  const legacyScope = platformDashboardActorScope(binding.machineId);
  const scopes = new Set([
    platformDashboardActorScope(binding.machineId, binding.platformUrl),
    legacyScope, // unattributable pre-multi-platform sessions always fail closed
  ]);
  // 反向枚举四个注册表，覆盖带 actor 的协管者与只持有一种状态的会话。
  for (const scope of scopes) {
    for (const authSessionId of platformAuthSessionsToRevoke(scope, [
      terminalControl,
      previewInteraction,
      authSessionConnections,
      controlCsrfTokens,
    ])) {
      if (isPlatformDashboardAuthSessionId(authSessionId, legacyScope)) {
        // A same-machine sibling must not make this old session live again.
        revokedLegacyPlatformAuthSessions.add(authSessionId);
      }
      endDashboardAuthSession(authSessionId);
    }
  }
  void broadcastOpenApiTransportReload();
}

dashboardSessions.onEnd(identity => {
  // Ends BOTH capabilities of the authentication (P1-5): write leases AND every
  // read socket the auth session opened (bound view-link capabilities included,
  // via the front proxy's read-socket index). New connections with a capability
  // minted under this authSessionId are refused by terminalAuthSessionLive.
  endDashboardAuthSession(identity.authSessionId);
});

function tcpPortAvailable(host: string, port: number, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let listened = false;
    const trackedSockets = new Set<import('node:net').Socket>();

    const destroyTracked = () => {
      for (const s of trackedSockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      trackedSockets.clear();
    };

    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      destroyTracked();
      try { (probe as any).closeAllConnections?.(); } catch { /* ignore */ }
      try { probe.close(); } catch { /* ignore */ }
      resolve(result);
    };

    const timer = setTimeout(() => {
      // If probe.listen succeeded but probe.close hung on lingering connections,
      // the port was bindable.
      finish(listened);
    }, timeoutMs);
    // Unref'd so the probe timer alone doesn't hold the event loop; the dashboard boot
    // already maintains persistent ref'd handles (oauthCallbackServer, registry, etc.).
    timer.unref?.();

    const probe = createTcpServer((socket) => {
      // Any connection arriving during the availability probe must be destroyed
      // immediately. This server only checks port availability; it never handles traffic.
      trackedSockets.add(socket);
      try { socket.destroy(); } catch { /* ignore */ }
    });
    probe.unref?.();
    probe.once('error', () => finish(false));
    probe.listen(port, host, () => {
      listened = true;
      destroyTracked();
      try { (probe as any).closeAllConnections?.(); } catch { /* ignore */ }
      probe.close(() => finish(true));
    });
  });
}

function dashboardPortAvailable(port: number): Promise<boolean> {
  if (!isWildcardBindHost(config.dashboard.host)) return Promise.resolve(true);
  // `botmux dashboard` talks to loopback even when the browser-facing server
  // binds wildcard. On macOS another process can hold 127.0.0.1:port while a
  // wildcard bind still succeeds, causing CLI HMAC calls to hit that process.
  return tcpPortAvailable('127.0.0.1', port);
}

// Per-process random marker served at /__selfcheck. Lets verifyDashboardBinding
// confirm a loopback request to our just-bound wildcard port reaches THIS
// process and not a shadow holding 127.0.0.1:port. The value is meaningless to
// anyone else, so exposing it is safe.
const DASHBOARD_SELF_NONCE = randomBytes(16).toString('hex');

/**
 * Post-bind loopback identity check handed to listenWithProbe (verifyBound).
 * dashboardPortAvailable is a PRE-bind gate, but on macOS a loopback occupant
 * can appear in the race window between that check and the wildcard listen, and
 * a 0.0.0.0 bind succeeds anyway while loopback routing favours the occupant —
 * so the dashboard would advertise a port it doesn't actually own on loopback.
 * This runs AFTER listen: dial 127.0.0.1:port/__selfcheck and require OUR nonce
 * back. A shadow answers with its own body/404 → `false` → listenWithProbe steps
 * up. Number-independent: it works no matter which port or who is shadowing.
 * Loopback-host binds can't be shadowed, so they short-circuit to true.
 *
 * Only an actual HTTP answer that is not ours counts as a shadow. A timeout or a
 * connection error is `'unconfirmed'`: the request is to OUR OWN process, so
 * "no answer in time" means this event loop did not get around to serving it —
 * which is exactly what happens on a fleet host where 55 daemons restart at
 * once. 2026-09 the old 2s/`false` version timed out under that load, released
 * a port the dashboard owned, and the release wedged: no LISTEN, no tunnel, no
 * log line, until someone restarted it by hand. listenWithProbe retries
 * 'unconfirmed' and then keeps the port.
 */
const DASHBOARD_SELF_CHECK_TIMEOUT_MS = 10_000;
function verifyDashboardBinding(port: number): Promise<VerifyBoundResult> {
  if (!isWildcardBindHost(config.dashboard.host)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const req = httpGet({ host: '127.0.0.1', port, path: '/__selfcheck', agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; if (body.length > 128) req.destroy(); });
      res.on('end', () => resolve(res.statusCode === 200 && body === DASHBOARD_SELF_NONCE));
      // Connection dropped mid-response: transport trouble, not a verdict.
      res.on('error', () => resolve('unconfirmed'));
    });
    req.setTimeout(DASHBOARD_SELF_CHECK_TIMEOUT_MS, () => { req.destroy(); resolve('unconfirmed'); });
    req.on('error', () => resolve('unconfirmed'));
  });
}

mkdirSync(REGISTRY_DIR, { recursive: true });
const registry = new DaemonRegistry(REGISTRY_DIR);
const lazyTopicLinkBackfill = createLazyTopicLinkBackfill({
  resolve: async (larkAppId, sessionId) => {
    const daemon = registry.getByAppId(larkAppId);
    if (!daemon) return false;
    try {
      const response = await fetchDaemonIpc(
        daemon.ipcPort,
        `/api/sessions/${encodeURIComponent(sessionId)}/resolve-thread-id`,
        { method: 'POST', signal: AbortSignal.timeout(5_000) },
      );
      if (!response.ok) return false;
      const body = await response.json() as { ok?: boolean; status?: string };
      return body.ok === true && body.status !== 'unresolved';
    } catch (error) {
      logger.debug(`[dashboard] lazy topic link backfill ${larkAppId}/${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  },
});
const aggregator = new Aggregator();
/**
 * P1-13：一个会话的预览目标失效时的收口动作（本进程侧）。
 *
 * 「失效」= 目标没了或换了主人：worker 换代 / 切 CLI / 会话关闭 / 端口被别的进程接管。
 * 这三件事必须一起做，少一件就留一扇后窗：
 *   1. 断掉该会话已经建立的预览 SSE / 长响应 / WebSocket——它们握手时是合法的，此刻
 *      仍在把一个**不再属于这个会话**的进程的内容送进浏览器；
 *   2. 收回该会话上的交互租约（resume 出来的新一代不得继承旧的「交互模式」授权）；
 *   3. 让持有会话的 daemon 清掉 previewTarget 并广播 `preview: null`——代理进程只有
 *      procfs 的只读视角，改不了会话行。
 */
const previewInvalidationsInFlight = new Set<string>();
function teardownSessionPreview(sessionId: string): void {
  authSessionConnections.closeSessionStreams(sessionId);
  previewInteraction.relockSession(sessionId);
}
function invalidateStalePreviewTarget(
  sessionId: string,
  ownerLarkAppId: string | undefined,
  staleTarget: SessionPreviewTarget,
): void {
  teardownSessionPreview(sessionId);
  if (!ownerLarkAppId || previewInvalidationsInFlight.has(sessionId)) return;
  // 每个会话同一时刻只发一次清理请求：刷新一次页面就是几十条子资源请求，逐条捅
  // daemon 会把一次失效放大成一场风暴。拒绝本身已经生效，这里只是让状态收敛。
  previewInvalidationsInFlight.add(sessionId);
  // P1-3：指名要作废的是判定失效的**那一次注册**。这条 DELETE 跨进程飞过去的途中，
  // 会话完全可以合法地重注册一个新目标；不带 revision 的清空会把它一起抹掉。
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/preview`
    + `?expectedRegisteredAt=${encodeURIComponent(staleTarget.registeredAt)}`;
  void proxyToDaemon(ownerLarkAppId, path, { method: 'DELETE' })
    .catch(() => { /* 清理是收敛动作；失败时本次拒绝依旧成立 */ })
    .finally(() => previewInvalidationsInFlight.delete(sessionId));
}

/**
 * 每一跳预览请求的判定入口（HTTP、WebSocket 升级、guard 页面共用同一条）。
 *
 * P1-12：归属复核只读 /proc/net/tcp{,6} 与 /proc/<pid>/stat（全体可读），所以即便
 * 代理进程与 daemon 不是同一个用户也能在每次落地前重新核验。
 */
function resolveDashboardSessionPreview(sessionId: string): PreviewProxyResolution {
  const owner = aggregator.ownerOf(sessionId);
  return resolveSessionPreviewForProxy({
    row: aggregator.getSession(sessionId),
    sessionId,
    ownerLarkAppId: owner,
    daemonOnline: !!owner && !!registry.getByAppId(owner),
    isTargetOwned: target => sessionPreviewTargetStillOwned(target),
    onStaleTarget: (staleSessionId, staleTarget) =>
      invalidateStalePreviewTarget(staleSessionId, owner, staleTarget),
  });
}
const sessionPreviewProxy = createSessionPreviewProxy({
  // Preview HTTP/WS never accepts ?t=. The user must first establish either
  // the legacy management cookie or an allow-listed short H5 session.
  authenticated: req => dashboardRequestIdentity(req) !== null,
  resolve: resolveDashboardSessionPreview,
  // P0: the sandboxed content stream is an opaque origin, so it carries no
  // cookie of any kind. Its path-scoped capability is the only credential —
  // signature + session binding + expiry here, plus central revocation
  // (logout / token rotation / platform unbind) through the same auth-session
  // liveness the bound terminal read capability uses.
  verifyContentCapability: (capability, sessionId) => {
    const verified = verifyPreviewContentCapability(SECRET, capability, sessionId);
    return verified.ok && terminalAuthSessionLive(verified.claims.authSessionId);
  },
  // P1-8: preview SSE / long responses / WebSocket bridges outlive the handshake
  // that authorised them. Index each stream under its auth session so logout /
  // rotation / unbind tears it down immediately. The content path carries no
  // cookie, so its owner is the capability's own authSessionId.
  // P1-13：同一条流再按 sessionId 建第二个索引。预览目标失效（换代 / 关闭 / 端口易主）
  // 时身份仍然有效，只能靠这个索引定点断流。
  // P1-4：这里同时是「登记点」和「最后一次判定点」。授权发生在拨号之前，而 dev
  // server 的握手最长可以拖 45 秒；这段窗口里的登出/到期/rotate/解绑扫描不到一条
  // 还没入索引的流。所以登记前把身份重新解一遍并复核存活：解不出身份（cookie 那条
  // 路的会话已经没了）或已不存活，一律 fail closed，由代理销毁上游、不回 101/200。
  // P1-1：同一段窗口里换靶也要 fail closed。身份没变、目标却已经换代 / 切 CLI /
  // 端口易主时，旧流握完手照样能拿到 200/101，还会被**重新登记**进索引——换靶那一刻
  // 的 teardown 扫的是索引，扫不到一条还没入索引的流。所以登记前把目标重解一遍
  // （`resolveDashboardSessionPreview` 内含每跳的 owner 复核）并与拨号时那个比指纹：
  // 不是同一次注册就不登记、不回 101/200，由代理销毁上游。
  bindStream: (req, ctx, close) => {
    const authSessionId = ctx.contentCapability
      ? previewContentCapabilityAuthSession(ctx.contentCapability, ctx.sessionId)
      : dashboardRequestIdentity(req)?.authSessionId ?? null;
    if (!authSessionId || !terminalAuthSessionLive(authSessionId)) return false;
    const current = resolveDashboardSessionPreview(ctx.sessionId);
    if (!current.ok || !sameSessionPreviewTarget(current.target, ctx.target)) return false;
    return authSessionConnections.register(authSessionId, close, ctx.sessionId);
  },
});
/**
 * P1-13：daemon 侧生命周期事件 → 预览收口。
 *
 * daemon 在每个权威换代边界广播 `preview: null`（worker 换代 / suspend / exit /
 * close），会话彻底结束时广播 `session.exited`。中央 Dashboard 订阅这些事件，把本地
 * 还挂着的预览长连接断掉、交互租约收回——否则「服务端已经没有目标了，浏览器那条流
 * 还在流」，而且 resume 之后旧的交互授权会直接落到新一代 CLI 上。
 *
 * P1-1：`session.spawned` 也要认。daemon 重启期间广播的 `preview: null` 是丢的（事件
 * 总线没有 replay buffer），重连之后只以 spawned 重放形式补齐。判据与记忆都在
 * `previewTeardownForDaemonEvent` 里——只有目标指纹**确实变了**才收口，否则每次 SSE
 * 重连都会误杀全部预览长连接。
 */
const lastSeenPreviewFingerprints = new Map<string, string>();
const handlePreviewLifecycleEvent = (ev: { type: string; body: unknown }): void => {
  const sessionId = previewTeardownForDaemonEvent(ev, lastSeenPreviewFingerprints);
  if (sessionId) teardownSessionPreview(sessionId);
};
// Hydration only seeds a missing baseline: duplicate SSE replay can be deduped
// without leaving the consumer blind to a later target change. Existing
// fingerprints change only through the lifecycle path, never through a possibly
// older snapshot arriving after a newer observation.
aggregator.onSessionHydrated(rows => {
  for (const row of rows) seedSessionPreviewFingerprintFromRow(row, lastSeenPreviewFingerprints);
});
aggregator.on(handlePreviewLifecycleEvent);
const previewGuardPage = createPreviewGuardPage({
  authenticated: req => dashboardRequestIdentity(req) !== null,
  resolve: resolveDashboardSessionPreview,
  mintContentCapability: (req, sessionId) => {
    const identity = dashboardRequestIdentity(req);
    return identity
      ? mintPreviewContentCapability(SECRET, sessionId, {
        userId: identity.userId,
        authSessionId: identity.authSessionId,
        expiresAt: identity.expiresAt,
      })
      : null;
  },
  // P1-11: the guard shell is same-origin with the dashboard and POSTs
  // unlock/activity/lock itself, so it needs its own control ticket.
  mintCsrfToken: req => {
    const identity = dashboardRequestIdentity(req);
    return identity ? controlCsrfTokens.mint(identity.authSessionId) : null;
  },
  // P2：解锁按钮按能力渲染，与工作台面板用同一份投影（canInteract）。平台
  // teammate/guest 这类 previewCapability=readonly 的身份，解锁 POST 本来就会被
  // 下面的 preview-interaction 路由 403；壳里不再画那个按钮，避免「点了才知道
  // 没权限」。这只是不渲染一个必然失败的入口，服务端门禁一分未松。
  canInteract: req => projectWorkbenchOperationCapabilities(dashboardRequestIdentity(req)).canInteract,
});
const sessionContentSearch = createSessionContentSearch({
  search: (request, options) => {
    if (process.env.BOTMUX_TOPIC_SEARCH === '0') throw new TopicIndexError('topic_search_disabled');
    return queryTopicSearchOffMainThread(config.session.dataDir, request, options);
  },
  now: Date.now,
  warn: reason => logger.warn(`[dashboard] content search unavailable: ${reason}`),
});

// Construct the resource monitor singleton before the primary coordination
// startup below: the host replica heartbeat's first publish can run while this
// module is still awaiting registry/daemon attachment (top-level awaits further
// down), and its sampleHostMetrics closure reads resourceMonitor.current().
// A TDZ access here rejects the heartbeat's unhandled first publish and kills
// the Dashboard process under Node. start() stays at the original site after
// the monitor config helpers are initialized; before the first sample the
// empty snapshot has no host field and the heartbeat reports no metrics.
const resourceMonitor = createResourceMonitorService({
  intervalMs: 10_000,
  topSessionLimit: 30,
  sessionHistoryMs: 3 * 60 * 60_000,
  aggregateHistoryMs: 24 * 60 * 60_000,
  listSessions: () => {
    const nameOf = dashboardBotNameLookup(monitorBotConfigs());
    return aggregator.getSessions()
      .filter(s => s.status !== 'closed')
      .map(s => toResourceMonitorSessionSeed(s, nameOf(String(s.larkAppId ?? ''))));
  },
  listDaemons: () => {
    const configs = monitorBotConfigs();
    return buildResourceMonitorDaemonSeeds(configs, registry.list(), dashboardBotNameLookup(configs));
  },
});

// Primary replicas need one shared route registry for Pod-local worker
// terminals. Initialize it before the `/s/*` front proxy so a request landing
// on a non-owner backend can resolve the current owner Dashboard NodePort.
const dashboardCoordinationRuntime = coordinationModeIsPrimary()
  ? await initializeDurableCoordinationRuntime({
      ...process.env,
      // Daemon providers own the Pod health snapshot/metrics. The dashboard's
      // narrow config/route provider must not race those reporters on one path.
      BOTMUX_COORDINATION_HEALTH_FILE: '',
    }, {
      allowPrimary: true,
      onProviderStderr: line => logger.warn(`[durable-provider] ${line}`),
      onProviderWarning: message => logger.warn(`[durable-provider] ${message}`),
    })
  : undefined;
const terminalRouteInstanceId = (process.env.MY_POD_NAME || process.env.HOSTNAME || `dashboard-${process.pid}`).trim();
const dashboardStartedAt = Date.now();
const replicaPoolConfig = dashboardCoordinationRuntime?.mode === 'primary'
  ? durableReplicaPoolEnvConfig(process.env, 'dashboard')
  : {
      // Non-primary mode never starts the pool or consumes its tuning knobs.
      // Resolve only the display/routing identity; invalid pool tuning must not
      // prevent an otherwise standalone Dashboard from starting.
      enabled: false,
      replicaId: resolveReplicaIdFromEnv(process.env, 'dashboard'),
      heartbeatMs: DURABLE_REPLICA_HEARTBEAT_DEFAULT_MS,
      ttlMs: DURABLE_REPLICA_TTL_DEFAULT_MS,
    };
const replicaPoolRegistry = dashboardCoordinationRuntime?.mode === 'primary'
  ? createDurableReplicaPoolRegistry({
      store: dashboardCoordinationRuntime.store,
      ownerId: `replica-pool-dashboard:${replicaPoolConfig.replicaId}:${process.pid}`,
      ttlMs: replicaPoolConfig.ttlMs,
    })
  : undefined;
let dashboardShuttingDown = false;
const replicaReadinessProbe = createReplicaReadinessProbe({
  coordinationMode: dashboardCoordinationRuntime?.mode ?? 'disabled',
  replicaId: replicaPoolConfig.replicaId,
  ...(dashboardCoordinationRuntime?.mode === 'primary'
    ? { store: dashboardCoordinationRuntime.store }
    : {}),
  isShuttingDown: () => dashboardShuttingDown,
  onWarn: message => logger.warn(`[cluster-readiness] ${message}`),
});
const hostReplicaHeartbeat = dashboardCoordinationRuntime?.mode === 'primary' && replicaPoolConfig.enabled
  ? startDurableHostReplicaHeartbeat({
      store: dashboardCoordinationRuntime.store,
      ownerId: `replica-pool-host:${replicaPoolConfig.replicaId}:${process.pid}`,
      replicaId: replicaPoolConfig.replicaId,
      heartbeatMs: replicaPoolConfig.heartbeatMs,
      ttlMs: replicaPoolConfig.ttlMs,
      versionTag: readBotmuxVersion(),
      sampleHostMetrics: () => {
        const host = resourceMonitor.current().host;
        if (!host) return {};
        return {
          cpuPercent: host.cpuPct,
          memoryUsedBytes: Math.max(0, host.memTotalBytes - host.memAvailableBytes),
          memoryLimitBytes: host.memTotalBytes,
        };
      },
      onWarn: message => logger.warn(`[replica-pool] ${message}`),
    })
  : undefined;
const peerForwardConfig = resolvePeerForwardEnvConfig(process.env);
if (dashboardCoordinationRuntime?.mode === 'primary') {
  for (const warning of peerForwardConfig.warnings) {
    logger.warn(`[peer-forward] ${warning}`);
  }
}
const peerEndpointRegistry = dashboardCoordinationRuntime?.mode === 'primary'
  ? createDurablePeerEndpointRegistry({
      store: dashboardCoordinationRuntime.store,
      ownerId: `peer-endpoint-dashboard:${replicaPoolConfig.replicaId}:${process.pid}`,
      ttlMs: replicaPoolConfig.ttlMs,
    })
  : undefined;
const peerEndpointHeartbeat = dashboardCoordinationRuntime?.mode === 'primary'
  && peerForwardConfig.enabled
  && peerForwardConfig.host
  && peerForwardConfig.port !== undefined
  ? startDurablePeerEndpointHeartbeat({
      store: dashboardCoordinationRuntime.store,
      ownerId: `peer-endpoint-heartbeat:${replicaPoolConfig.replicaId}:${process.pid}`,
      replicaId: replicaPoolConfig.replicaId,
      host: peerForwardConfig.host,
      port: peerForwardConfig.port,
      heartbeatMs: replicaPoolConfig.heartbeatMs,
      ttlMs: replicaPoolConfig.ttlMs,
      onWarn: message => logger.warn(`[peer-forward] ${message}`),
    })
  : undefined;
if (dashboardCoordinationRuntime?.mode === 'primary' && peerForwardConfig.enabled && !peerEndpointHeartbeat) {
  logger.warn('[peer-forward] BOTMUX_PEER_FORWARD_SECRET is set, but peer endpoint host/port '
    + '(BOTMUX_PEER_FORWARD_HOST or BOTMUX_TERMINAL_ROUTE_HOST + port) is missing or invalid; '
    + 'this replica can forward outbound triggers but cannot be discovered as a peer target');
}
const terminalRouteRegistry = dashboardCoordinationRuntime?.mode === 'primary'
  ? createDurableTerminalRouteRegistry({
      store: dashboardCoordinationRuntime.store,
      ownerId: `terminal-route-dashboard:${terminalRouteInstanceId}:${process.pid}`,
    })
  : undefined;
const dispatchLocalTrigger: TriggerPeerRouterDeps['dispatchLocal'] = (request, logContext, webhookUser, connectorAgent, webhookWorkingDir) =>
  dispatchTriggerRequest(request, { proxyToDaemon }, logContext, webhookUser, connectorAgent, webhookWorkingDir);
const triggerPeerRouter = dashboardCoordinationRuntime?.mode === 'primary'
  && peerForwardConfig.enabled
  && peerForwardConfig.secret
  && peerEndpointRegistry
  && replicaPoolRegistry
  ? createTriggerPeerRouter({
      localReplicaId: replicaPoolConfig.replicaId,
      secret: peerForwardConfig.secret,
      peerEndpoints: peerEndpointRegistry,
      replicaPool: replicaPoolRegistry,
      ...(terminalRouteRegistry ? { terminalRoute: terminalRouteRegistry } : {}),
      isShuttingDown: () => dashboardShuttingDown,
      hasLocalBot: larkAppId => registry.getByAppId(larkAppId) !== undefined,
      hasLocalLiveSession: sessionId => aggregator.hasLiveTerminalWorker(sessionId),
      dispatchLocal: dispatchLocalTrigger,
      onWarn: message => logger.warn(`[peer-forward] ${message}`),
    })
  : undefined;
const peerTriggerForwardHandler = createPeerTriggerForwardHandler({
  enabled: Boolean(dashboardCoordinationRuntime?.mode === 'primary' && peerForwardConfig.enabled && peerForwardConfig.secret),
  ...(peerForwardConfig.secret ? { secret: peerForwardConfig.secret } : {}),
  localReplicaId: replicaPoolConfig.replicaId,
  isShuttingDown: () => dashboardShuttingDown,
  isDraining: () => triggerPeerRouter ? triggerPeerRouter.isLocalDraining() : false,
  hasLocalLiveSession: sessionId => aggregator.hasLiveTerminalWorker(sessionId),
  dispatchLocal: dispatchLocalTrigger,
  queryLocalTriggerResult: async ({ sessionId, botId, triggerId }) => {
    const owner = aggregator.ownerOf(sessionId) ?? botId;
    if (!owner) {
      return { status: 404, bodyText: JSON.stringify({ ok: false, error: 'unknown_session' }) };
    }
    const suffix = triggerId ? `?triggerId=${encodeURIComponent(triggerId)}` : '';
    const upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sessionId)}/trigger-result${suffix}`, { method: 'GET' });
    return { status: upstream.status, bodyText: await upstream.text() };
  },
  onWarn: message => logger.warn(`[peer-forward] ${message}`),
});
const auxiliaryGcRuntime = dashboardCoordinationRuntime?.mode === 'primary'
  ? startDurableAuxiliaryGcRuntime({
      store: dashboardCoordinationRuntime.store,
      ownerId: `auxiliary-gc-dashboard:${replicaPoolConfig.replicaId}:${process.pid}`,
      onWarn: message => logger.warn(`[auxiliary-gc] ${message}`),
    })
  : undefined;
const sessionRetentionConfig = resolveDurableSessionRetentionConfig(process.env);
for (const warning of sessionRetentionConfig.warnings) {
  logger.warn(`[session-retention] ${warning}`);
}
const sessionRetentionRuntime = dashboardCoordinationRuntime?.mode === 'primary' && sessionRetentionConfig.enabled
  ? startDurableSessionRetentionRuntime({
      store: dashboardCoordinationRuntime.store,
      ownerId: createDurableSessionRetentionOwnerId(replicaPoolConfig.replicaId),
      closedRetentionMs: sessionRetentionConfig.closedRetentionMs,
      shadowRetentionMs: sessionRetentionConfig.shadowRetentionMs,
      corruptRetentionMs: sessionRetentionConfig.corruptRetentionMs,
      capacityLimit: sessionRetentionConfig.capacityLimit,
      warningRatio: sessionRetentionConfig.warningRatio,
      criticalRatio: sessionRetentionConfig.criticalRatio,
      intervalMs: sessionRetentionConfig.intervalMs,
      onWarn: message => logger.warn(`[session-retention] ${message}`),
    })
  : undefined;
const queueRetentionConfig = resolveDurableQueueRetentionConfig(process.env);
for (const warning of queueRetentionConfig.warnings) {
  logger.warn(`[queue-retention] ${warning}`);
}
const queueRetentionRuntime = dashboardCoordinationRuntime?.mode === 'primary' && queueRetentionConfig.enabled
  ? startDurableQueueRetentionRuntime({
      store: dashboardCoordinationRuntime.store,
      ownerId: createDurableQueueRetentionOwnerId(replicaPoolConfig.replicaId),
      inboxRetentionMs: queueRetentionConfig.inboxRetentionMs,
      intervalMs: queueRetentionConfig.intervalMs,
      batchLimit: queueRetentionConfig.batchLimit,
      onWarn: message => logger.warn(`[queue-retention] ${message}`),
    })
  : undefined;
const durableWebhookIdempotency = dashboardCoordinationRuntime?.mode === 'primary'
  ? createDurableWebhookIdempotency({
      store: dashboardCoordinationRuntime.store,
      ownerId: `webhook-idempotency:${replicaPoolConfig.replicaId}:${process.pid}`,
      onWarn: message => logger.warn(`[webhook-idempotency] ${message}`),
    })
  : undefined;
durableDashboardSessionSync = dashboardCoordinationRuntime?.mode === 'primary'
  ? createDurableDashboardSessionSync({
      store: dashboardCoordinationRuntime.store,
      sessions: dashboardSessions,
      ownerId: `dashboard-session:${replicaPoolConfig.replicaId}:${process.pid}`,
      localReplicaId: replicaPoolConfig.replicaId,
      listActiveAuthSessionIds: () => [
        ...dashboardSessions.authSessionIds(),
        ...terminalControl.authSessionIds(),
        ...previewInteraction.authSessionIds(),
        ...authSessionConnections.authSessionIds(),
        ...controlCsrfTokens.authSessionIds(),
      ],
      onSessionRevoked: authSessionId => endDashboardAuthSession(authSessionId),
      onWarn: message => logger.warn(`[dashboard-session-sync] ${message}`),
    })
  : undefined;
durableDashboardSessionSync?.startPolling();
durableApiTokenStore = dashboardCoordinationRuntime?.mode === 'primary'
  ? createDurableApiTokenStore({
      store: dashboardCoordinationRuntime.store,
      ownerId: `api-token-dashboard:${replicaPoolConfig.replicaId}:${process.pid}`,
      sourceReplicaId: replicaPoolConfig.replicaId,
      onWarn: message => logger.warn(`[api-token-store] ${message}`),
    })
  : undefined;
if (durableApiTokenStore && dashboardCoordinationRuntime) {
  // Upgrade path for primary deployments that already issued tokens through the
  // per-host ~/.botmux/.api-tokens.json store (the pre-PR primary wiring still
  // used the local file). Idempotent and create-only; each replica imports its
  // own host's file into the shared namespace. Failure is logged and does not
  // block startup (the request gate fails closed on durable outages; the CLI
  // runs the same migration on invocation).
  try {
    const migration = await migrateLocalApiTokensIntoDurable({
      store: dashboardCoordinationRuntime.store,
      ownerId: `api-token-migration:${replicaPoolConfig.replicaId}:${process.pid}`,
      tokensPath: API_TOKENS_PATH,
      onWarn: message => logger.warn(`[api-token-store] ${message}`),
    });
    if (migration.total > 0) {
      logger.info(
        `[api-token-store] local token migration: total=${migration.total} imported=${migration.imported} existing=${migration.existing} failed=${migration.failed}`,
      );
    }
  } catch (error) {
    logger.warn(`[api-token-store] local API token migration failed; durable store remains authoritative: ${error instanceof Error ? error.message : String(error)}`);
  }
}
durableApiTokenStore?.startPolling({
  listActiveTokenIds: () => {
    const ids: string[] = [];
    for (const authSessionId of authSessionConnections.authSessionIds()) {
      const tokenId = parseApiTokenAuthSessionId(authSessionId);
      if (tokenId) ids.push(tokenId);
    }
    return ids;
  },
  onInactive: tokenId => endDashboardAuthSession(apiTokenAuthSessionId(tokenId)),
});
const personalOwnerDmUnionIdForTurn = (sessionId: string, turnId: string): string | undefined => {
  const policy = sessionStore.getSession(sessionId)?.replyTargets?.[turnId]?.substituteOwnerPolicy;
  return policy?.personal === true ? policy.personalOwner?.unionId : undefined;
};
const terminalFrontProxy = createTerminalFrontProxy({
  resolvePort: sessionId => (
    aggregator.terminalProxyPortOf(sessionId) ?? liveV3TerminalPortForSession(v3RunsDir(), sessionId)
  ),
  // #2062: cross-replica routing exists only when primary coordination is on.
  // Single-replica Dashboards install neither hook and keep the local-only path.
  ...(terminalRouteRegistry
    ? {
        resolveRemoteTarget: async (sessionId: string) => {
          const route = await terminalRouteRegistry.resolveSession(sessionId, terminalRouteInstanceId);
          return route ? { host: route.host, port: route.port } : undefined;
        },
        isLocalTerminalLive: (sessionId: string) => aggregator.hasLiveTerminalWorker(sessionId),
      }
    : {}),
  resolveActor: dashboardRequestIdentity,
  personalOwnerDmUnionId: personalOwnerDmUnionIdForTurn,
  ownerDmProof: (sessionId, turnId, capability) => {
    const ownerUnionId = personalOwnerDmUnionIdForTurn(sessionId, turnId);
    if (!ownerUnionId || !peerForwardConfig.secret) return null;
    return signPersonalOwnerDmProof(peerForwardConfig.secret, {
      sessionId, turnId, ownerUnionId, capability: capability ?? 'controlled',
    });
  },
  verifyOwnerDmProof: (sessionId, turnId, capability, proof) => {
    const ownerUnionId = personalOwnerDmUnionIdForTurn(sessionId, turnId);
    if (!ownerUnionId || !peerForwardConfig.secret) return false;
    return verifyPersonalOwnerDmProof(peerForwardConfig.secret, {
      sessionId, turnId, ownerUnionId, capability,
    }, proof);
  },
  control: terminalControl,
  // P1-5: bound `?viewToken=` capabilities are refused once the auth session
  // they were minted under ended, and their bridged sockets are indexed so
  // logout/expiry closes them immediately (see dashboardSessions.onEnd).
  viewCapabilityAuthSession: (sessionId, viewToken) =>
    terminalViewCapabilityAuthSession(SECRET, sessionId, viewToken),
  isAuthSessionLive: terminalAuthSessionLive,
  ...(durableDashboardSessionSync
    ? {
        revalidateAuthSession: async (authSessionId: string) => {
          const status = await durableDashboardSessionSync!.syncAuthSession(authSessionId);
          if (status === 'revoked') return false;
          return terminalAuthSessionLive(authSessionId);
        },
      }
    : {}),
  // P1-5: this proxy is the ONLY consumer allowed to spend a view capability.
  // The countersignature proves the loopback hop passed through here — and
  // therefore through the liveness check above — so a raw view URL aimed at the
  // worker port or the daemon's own `/s/` proxy is refused by the worker.
  viewCapabilityForwardProof: viewToken => terminalViewForwardProof(SECRET, viewToken),
  // #2004: lets the daemon proxy wake a suspended session for a signed-in viewer.
  wakeProof: sessionId => signTerminalWakeProof(SECRET, sessionId),
});

// #2062: advertise this replica's live terminals so a request landing on a
// peer Dashboard can be forwarded here. Primary-only; a single-replica
// Dashboard installs no listener and no timer.
const terminalRouteHost = process.env.BOTMUX_TERMINAL_ROUTE_HOST?.trim();
const terminalRoutePort = durableTerminalRoutePort(process.env);
if (terminalRouteRegistry && terminalRouteHost && terminalRoutePort !== undefined) {
  const terminalRoutePublisher = createDurableTerminalRoutePublisher({
    registry: terminalRouteRegistry,
    listRows: () => aggregator.getSessions(),
    ownerInstanceId: terminalRouteInstanceId,
    host: terminalRouteHost,
    port: terminalRoutePort,
    onWarn: message => logger.warn(`[terminal-route] ${message}`),
  });
  aggregator.on(ev => {
    if (ev.type === 'session.spawned' || ev.type === 'session.update') {
      void terminalRoutePublisher.schedule();
    }
  });
  // A restored live row must publish even when its first SSE replay is wholly
  // unchanged and therefore deduped. schedule() coalesces bursts and trails
  // rows observed during an in-flight pass, without bypassing freshness throttling.
  aggregator.onSessionHydrated(() => { void terminalRoutePublisher.schedule(); });
  const terminalRouteHeartbeat = setInterval(() => {
    void terminalRoutePublisher.schedule();
  }, 10_000);
  terminalRouteHeartbeat.unref?.();
} else if (terminalRouteRegistry) {
  logger.warn('[terminal-route] primary coordination is on but BOTMUX_TERMINAL_ROUTE_HOST / '
    + 'BOTMUX_TERMINAL_ROUTE_PORT (or BOTMUX_DASHBOARD_PORT) is unset or invalid; '
    + 'terminals on this replica are not reachable from peer replicas');
}
const sessionPresentation = createSessionPresentationCoordinator(aggregator, async () => null,
  async (appId, row, options) => {
    const daemon = registry.getByAppId(appId);
    if (!daemon) return null;
    const response = await fetchDaemonIpc(daemon.ipcPort,
      `/api/sessions/${encodeURIComponent(String(row.sessionId))}/workspace${options.force ? '?force=1' : ''}`,
      { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return null; // Older daemons remain usable without metadata.
    const body = await response.json() as { workingDir?: string; backendType?: string | null; workspace?: WorkspaceMetadata };
    if (body.backendType !== undefined && body.backendType !== (row.backendType ?? null)) return null;
    return body.workingDir === row.workingDir ? body.workspace ?? null : null;
  });
const groupsMatrixSnapshot = createGroupsMatrixSnapshot(buildGroupsMatrix, {
  onRefreshError: error => logger.warn(`[dashboard] groups matrix refresh failed: ${String(error)}`),
});
async function buildAggregatedInsightsSummary(limit: number): Promise<SafeInsightOverview> {
  // Per-daemon timeout + isolate failures: an upstream insight parse can be
  // heavy, so a slow/hung daemon must not stall the aggregated summary. A
  // timed-out / errored chunk drops to null and is filtered out below.
  const chunks = await Promise.all(registry.list().map(async d => {
    try {
      const upstream = await proxyToDaemon(d.larkAppId, `/api/insights/summary?limit=${limit}`, {
        method: 'GET',
        signal: AbortSignal.timeout(INSIGHT_FANOUT_TIMEOUT_MS),
      });
      if (!upstream.ok) return null;
      const body = await upstream.json().catch(() => null) as { overview?: SafeInsightOverview } | null;
      return body?.overview ?? null;
    } catch {
      return null;
    }
  }));
  return mergeSafeInsightOverviews(chunks.filter((x): x is SafeInsightOverview => !!x), { limit });
}
const insightsSummaryCache = createInsightsSummaryCache(buildAggregatedInsightsSummary, {
  onRefreshError: error => logger.warn(`[dashboard] insights summary refresh failed: ${String(error)}`),
});
let groupsRosterSignature = botsRosterSignature(registry.list());
registry.on((online) => {
  const next = botsRosterSignature(online);
  if (next === groupsRosterSignature) return;
  groupsRosterSignature = next;
  groupsMatrixSnapshot.invalidate();
});

// Keep Git-derived fields in the central read-model so REST snapshots and SSE
// share one row shape. Idle/limited turn boundaries force a branch refresh
// after the CLI has had a chance to change repositories — that is one
// `git rev-parse` per session per turn, bounded by the resolver's concurrency
// cap, NOT a slow background poll.
aggregator.on(sessionPresentation.onEvent);
// 回复模式改动可能来自飞书里的 `/reply-mode`（daemon 进程内写），dashboard 侧
// 只能经 daemon SSE 得知 —— 收到就让群矩阵快照失效，避免 TTL 内展示旧的继承/覆盖状态。
aggregator.on(ev => {
  if (dashboardEventInvalidatesGroupsMatrix(ev)) groupsMatrixSnapshot.invalidate();
});

// 宿主网页终端（管理 → 终端，owner-only）：本机登录 shell / tmux / herdr attach。
const hostTerminalManager = createHostTerminalManager({
  getActiveToken: currentDashboardToken,
  // WS 升级不经 HTTP auth gate，所以在这里把 `/api/host-terminal` 那条 `legacyAuthed`
  // 门禁原样喂进去：解析出的身份必须是本机 legacy 管理身份，带平台角色头（X-Botmux-Role）
  // 的请求不算——它带的也是本机活跃 cookie，只比 cookie 会把宿主 shell 开放给终端分享
  // 链接上的 guest。平台机器 Dashboard（`m-`）反代不注入角色头，那里进来的机器主人和
  // 协管者解析成 legacy 身份、可以用（见 host-terminal.ts 顶注）。
  isLegacyManagementRequest: (req) => dashboardRequestIdentity(req)?.kind === 'legacy-dashboard',
  // `bmx-<sessionId 前 8 位>`（TmuxBackend.sessionName）→ 「bot · 话题」，让终端页的
  // tmux 列表里托管会话有个人话名字。
  describeManagedTmuxSession: (name) => {
    const prefix = name.slice('bmx-'.length);
    if (prefix.length !== 8) return undefined;
    for (const s of aggregator.getSessions()) {
      if (!s.sessionId.startsWith(prefix)) continue;
      const row = s as { botName?: unknown; title?: unknown };
      const botName = (s.larkAppId ? dashboardBotNameLookup()(s.larkAppId) : undefined) ?? row.botName;
      const parts = [botName, row.title].filter((v): v is string => typeof v === 'string' && !!v.trim());
      return parts.length ? parts.join(' · ') : undefined;
    }
    return undefined;
  },
});

/**
 * Resolve which daemon owns a schedule row. For rows with an explicit
 * `larkAppId`, returns that. For legacy rows (no owner stamp), falls back to
 * the primary daemon (botIndex === 0) — the only daemon that executes legacy
 * tasks (see scheduler.belongsToOwner). Returns undefined when the row is
 * genuinely unknown or no daemon is online.
 */
/**
 * Read-only directory listing for the dashboard sandbox-paths tree picker.
 * Served locally by the dashboard process (same host as the daemons). Returns
 * immediate CHILD DIRECTORIES only — never file contents. Trust model matches
 * validateWorkingDir: the caller is an authed admin and the daemon already runs
 * prompts with full FS access, so this is a convenience browser, not a security
 * boundary. Symlinks are realpath-resolved; a raw path is never echoed into an
 * error the browser renders verbatim.
 */
function listDirLocally(rawPath: string): {
  ok: boolean;
  path: string | null;
  parent: string | null;
  entries: { name: string; path: string; kind: 'dir' }[];
  home?: string;
  error?: string;
} {
  // Canonicalize $HOME so the root entry + the `~` the frontend expands both use
  // the SAME canonical form the child listings (realpathSync below) and the
  // worker's sandbox binds use. On a symlinked-$HOME host (/home/u →
  // /data00/home/u) the lexical homedir() would make `~/.claude` expand to
  // /home/u/.claude while the tree's child nodes come back as /data00/... — the
  // picker would then never match `~`-relative tier entries.
  let home = homedir();
  try { home = realpathSync(home); } catch { /* lexical fallback if unresolvable */ }
  if (!rawPath) {
    // Root view: HOME first (the common case), then filesystem root. `home` is
    // also returned explicitly so the frontend doesn't guess from entries[0].
    const roots = [...new Set([home, '/'])];
    return {
      ok: true, path: null, parent: null, home,
      entries: roots.map(p => ({ name: p, path: p, kind: 'dir' as const })),
    };
  }
  const expanded = rawPath.startsWith('~') ? join(home, rawPath.slice(1)) : rawPath;
  let resolved: string;
  try { resolved = realpathSync(expanded); }
  catch { return { ok: false, path: null, parent: null, entries: [], error: 'path_not_found' }; }
  let entries: { name: string; path: string; kind: 'dir' }[];
  try {
    entries = readdirSync(resolved, { withFileTypes: true })
      .filter(d => {
        try { return d.isDirectory() || (d.isSymbolicLink() && statSync(join(resolved, d.name)).isDirectory()); }
        catch { return false; }
      })
      .map(d => ({ name: d.name, path: join(resolved, d.name), kind: 'dir' as const }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e: any) {
    return { ok: false, path: resolved, parent: null, entries: [], error: e?.code === 'EACCES' ? 'permission_denied' : 'cannot_read_dir' };
  }
  const parent = resolved === '/' ? null : dirname(resolved);
  return { ok: true, path: resolved, parent, entries };
}

function listDshProfiles(): string[] {
  const profilesDir = join(homedir(), '.dsh', 'profiles');
  try {
    return readdirSync(profilesDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('_'))
      .filter(d => {
        try { return existsSync(join(profilesDir, d.name, 'cordis.yml')); }
        catch { return false; }
      })
      .map(d => d.name)
      .sort();
  } catch {
    return [];
  }
}

function createDshProfile(name: string): string {
  const profilesDir = join(homedir(), '.dsh', 'profiles');
  const profileDir = join(profilesDir, name);
  mkdirSync(profileDir, { recursive: true });

  // dsh judges a profile's existence by its package.json (not the directory
  // or cordis.yml). Non-shipped profiles must include the dsh-base bundle.
  const pkgJson = join(profileDir, 'package.json');
  const isNewSkeleton = !existsSync(pkgJson);
  if (isNewSkeleton) {
    const pkg = {
      name: `dsh-profile-${name}`,
      private: true,
      dependencies: {
        '@deepseek-ai/dsh-sdk-jsonrpc-server': '^0.1.1-rc.1',
        '@deepseek-ai/dsh-sdk-protocol': '^0.1.1-rc.1',
      },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    };
    writeFileSync(pkgJson, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  }

  const cordisYml = join(profileDir, 'cordis.yml');
  if (!existsSync(cordisYml)) {
    writeFileSync(cordisYml, '# dsh profile root — edit cordis.patch.yml, not this file.\n[]\n', 'utf8');
  }

  const cordisPatchYml = join(profileDir, 'cordis.patch.yml');
  if (!existsSync(cordisPatchYml)) {
    // Minimal headless SDK profile. dsh-base provides the full plugin tree
    // (agent, llm, bash, fs, sessions, sandbox, subagent, etc.). This layer
    // only disables the Web GUI and inserts the JSON-RPC server.
    // Community plugins are added by the user with `dsh plugin add`.
    const patch = [
      `# DSH profile: ${name} (headless JSON-RPC server)`,
      `# Auto-generated by botmux. dsh-base provides the full plugin tree;`,
      `# this layer only disables the Web GUI and inserts the SDK server.`,
      `# Add community plugins with: dsh plugin --profile ${name} add <pkg>`,
      ``,
      `- id: hmr`,
      `  disabled: true`,
      `- id: web`,
      `  disabled: true`,
      `- id: web-search-deepseek`,
      `  disabled: true`,
      `- id: tool-web`,
      `  disabled: true`,
      ``,
      `- insert:`,
      `    - id: sdk-jsonrpc-server`,
      `      name: '@deepseek-ai/dsh-sdk-jsonrpc-server'`,
      ``,
    ].join('\n');
    writeFileSync(cordisPatchYml, patch, 'utf8');
  }

  // Install profile dependencies. Keyed on node_modules existence, not
  // package.json — if the install fails the skeleton files are on disk but
  // node_modules is not, so the next run retries. Fails loud on error so the
  // dashboard POST handler can surface it to the caller.
  const nodeModules = join(profileDir, 'node_modules');
  if (!existsSync(nodeModules)) {
    const dshBin = resolveCommandEntry('dsh');
    installDshProfileDeps(name, dshBin);
  }

  return name;
}

function resolveScheduleOwner(id: string): string | undefined {
  const explicit = aggregator.scheduleOwnerOf(id);
  if (explicit) return explicit;
  if (!aggregator.scheduleExists(id)) return undefined;
  const primary = registry.list().find(d => d.botIndex === 0);
  return primary?.larkAppId;
}
// 飞书 Web 登录态刷新（机器人改名缺登录态时的 dashboard 扫码入口）。机器级单例，
// 写 ~/.botmux/feishu-session.json，与 setup / onboarding 复用同一份登录态。
const feishuLogin = new FeishuLoginManager();
/** Live event subscription per bot, with the IPC port it is bound to: a daemon
 *  that restarts on another port keeps the same app id, so the port is what
 *  tells a still-valid subscription from one dialling a dead endpoint. */
const subs = new Map<string, { off: () => void; ipcPort: number }>();
const attaching = new Set<string>();   // dedup concurrent attaches per appId

interface ResolvedDashboardSettings {
  /** Machine-wide prefix applied only by the `/group` and `/g` slash commands. */
  groupNamePrefix: string;
  /** Machine-wide "group is ready" @-owner notice on every creation path. Default ON. */
  groupOwnerNotice: boolean;
  /** Machine-wide default for the #4583 bot-to-bot serial queue. Default ON;
   *  only an explicit stored false shows the switch off. Per-bot tri-state
   *  `botToBotSerialInput` overrides it. */
  botToBotSerialInput: boolean;
  /** Machine-wide bot↔bot loop breaker effective config (sender-isolated cap).
   *  Default ON, limit 100/30min; per-bot overrides are resolved in the dispatcher. */
  botLoopBreaker: { enabled: boolean; limit: number };
  /** Machine-wide directory for new botmux-created worktrees; '' = next to the repo. */
  worktreeRoot: string;
  /** Machine-wide backing root for session scratch; '' = ~/.cache default. */
  sessionTmpRoot: string;
  /** Default 0/OFF: opt-in whole-tree idle retention for active sessions. */
  sessionTmpIdleMaxDays: number;
  larkOpenApiBaseUrls: { feishu: string; lark: string };
  publicReadOnly: boolean;
  /** Default-OFF switch: local TCP peers (loopback / host NIC addresses) auto-owner. */
  trustLocalPeer: boolean;
  openTerminalInFeishu: boolean;
  sidebarLinkDomains: string[];
  taskProgressInCard: boolean;
  taskProgressMinSteps: number;
  enableLocalCliOpen: boolean;
  localCliOpenMode: 'attach' | 'resume';
  sessionTitleMode: SessionTitleMode;
  /** Experimental current-chat bot discovery via Lark `/members/bots`. Default ON. */
  chatBotDiscovery: boolean;
  codexRpcInput: boolean;
  autoUpgradeCodexSessions: boolean;
  terminalEffortWriteback?: boolean;
  /** Experimental, default OFF: reap tmux servers orphaned by a previous
   *  daemon generation at daemon startup (automatic process kill). */
  reapOrphanTmuxServers: boolean;
  /** Default ON, REPORT-ONLY periodic orphan session sweep. */
  tmuxOrphanSessionSweep: boolean;
  /** Default OFF: narrow bare-wrapper kill arm of the session sweep. */
  tmuxOrphanSessionBareWrapperKill: boolean;
  /** Whether botmux auto-bypasses Codex's interactive hook-trust gate for
   *  Codex-family plain-TUI launches. Default ON (only an explicit false disables). */
  bypassCodexHookTrust: boolean;
  hideCodexRateLimitModelNudge: boolean;
  /** Machine-wide reply-card footer brand signature switch. Default ON. */
  cardBrandLabel: boolean;
  /** Turn initiator may press the safe keys on stuck cards. Default ON. */
  stuckCardInitiatorKeys: boolean;
  modelQueueNotify: boolean;
  codexNotifier: {
    enabled: boolean;
    targetBotAppId: string | null;
    notifyWhen: 'locked_only' | 'always';
    platformSupported: boolean;
    hookInstalled: boolean;
    botOptions: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      recipientConfigured: boolean;
      recipientVerified: boolean;
      recipientHint: string | null;
    }>;
    targetDaemonOnline: boolean;
    pendingCount: number;
    workerOnline: boolean;
    lastError: { at: string; message: string; retryAt: string } | null;
  };
  /** Machine-wide host-overload alert. Default OFF. Delivered by the selected
   *  notifier bot's daemon (any non-apiOnly bot with a resolvable admin). */
  hostOverloadAlert: {
    enabled: boolean;
    targetBotAppId: string | null;
    enterLoadRatio: number;
    enterMemUsedFrac: number;
    botOptions: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      apiOnly: boolean;
      recipientConfigured: boolean;
      recipientVerified: boolean;
      recipientHint: string | null;
    }>;
    targetDaemonOnline: boolean;
  };
  personalSubstitute: { revision: string } & Omit<PersonalSubstituteGlobalConfig, 'targetBotAppId'> & {
    targetBotAppId: string | null;
    botOptions: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      online: boolean;
      legacyReplyAsOwner: boolean;
      readOnlySupported: boolean;
      guestGuardSupported: boolean;
      guestToolPolicy: ResolvedGuestToolPolicy;
      sandbox: BotConfig['sandbox'];
      ownerGroupFollow: { enabled: boolean };
      /** Safe, already-resolved owner suggestion for this app; never a write. */
      defaultOwnerTarget?: SubstituteTarget;
    }>;
    /** Tenant-stable deployment owner fallback when a Bot has no owner ID. */
    defaultOwnerTarget: SubstituteTarget | null;
    legacyOwnerBotAppIds: string[];
  };
  /** Experimental anti-resend guidance in botmux routing hints. Default OFF. */
  noVisibleOutputHint: boolean;
  /** Experimental cross-principal turn isolation (XPI). Default OFF. */
  crossPrincipalInterruption: boolean;
  /** Experimental recall-triggered session actions (queued cancel / rewind). Default OFF. */
  recallSessionAction: boolean;
  /** Schedule delegation switches and host bot grants. Private for anonymous
   *  read-only viewers. */
  scheduleBotGrants: {
    createEnabled: boolean;
    selfManageEnabled: boolean;
    childOneShotEnabled: boolean;
    grants: ScheduleBotGrant[];
    /** Hand-edited entries the reader dropped; a save would not keep them. */
    ignoredCount: number;
    botOptions: Array<{ larkAppId: string; botName: string | null }>;
  };
  /** Machine-wide VC meeting listener kill-switch. Default ON. */
  vcMeetingAgent: {
    enabled: boolean;
    /** Detected lark-cli version, or null if not installed. */
    larkCliVersion?: string | null;
    /** True when the installed lark-cli meets the VC bot minimum version. */
    larkCliMeetsRequirement?: boolean;
    /** Background host probe is still running; UI may follow up without remount. */
    larkCliProbePending?: boolean;
    /** Minimum lark-cli version required for VC bot meeting commands. */
    larkCliMinVersion?: string;
  };
  repoPickerMode: RepoPickerMode;
  /** Auto-update / auto-restart schedule (off by default). */
  maintenance: MaintenanceConfig;
  /** True when running from a source checkout. */
  localDevInstall: boolean;
  /** False for package layouts whose owning updater is not supported. */
  autoUpdateSupported: boolean;
  /** Optional local project whiteboard. Disabled by default. */
  whiteboard: WhiteboardConfig;
  /** Machine-wide v3 Workflow feature switch. Default ON; set false to disable
   *  the `/workflow` grill, Saved-Workflow run/save, the botmux-workflow skill
   *  family, and the CLI authoring/run subcommands host-wide. `nodeExecutor`
   *  is the experimental executor frozen into newly authorized runs;
   *  `handoffIdentity` whether those runs hand their initiator's identity to
   *  the node bots. */
  workflow: { enabled: boolean; nodeExecutor: 'ephemeral' | 'bot'; handoffIdentity: boolean };
  /** Machine-wide execution admission defaults; null = not configured (off). */
  executionConcurrency: import('./core/execution-capacity-policy.js').ExecutionConcurrencyConfig | null;
  /** Machine-wide Claude Code prompt-cache default; null = not configured. */
  promptCache: import('./services/prompt-cache-policy.js').PromptCacheConfig | null;
  /** Machine-wide automatic continuation after provider failures; null = not configured (off). */
  providerRecovery: import('./services/provider-recovery-policy.js').ProviderRecoveryConfig | null;
  /** Machine-wide Compiled Wiki L1 index defaults; null = not configured (off). */
  compiledWiki: import('./core/wiki/index.js').CompiledWikiConfig | null;
  /** 定时自动清理空闲会话。默认关闭。olderThanHours/intervalMinutes 反映当前
   *  生效值（含默认回退）。 */
  sessionCleanup: {
    archiveCodex?: boolean;
    enabled: boolean;
    olderThanHours: SessionCleanupHours;
    intervalMinutes: number;
  };
  /** Machine-wide multi-topic orchestration switch. Default OFF; the nested
   *  dispatch task-tree card switch is default OFF. */
  multiTopic: { enabled: boolean; taskTreeCard: boolean };
  /** Machine-wide task-routing config, including advanced fields for round-trip preservation. */
  taskRouting: import('./core/task-routing/model.js').TaskRoutingGlobalConfig & {
    enabled: boolean;
    botOptions: Array<{
      larkAppId: string;
      botName: string | null;
      cliId: string;
      online: boolean;
      oneShotAllowed: boolean;
    }>;
  };
  /** 远程访问: emit central-platform URLs (terminals / cards / webhooks) instead
   *  of local host:port. Off by default; only meaningful when bound. */
  remoteAccess: boolean;
  /** 持久化的 OAuth 授权回跳基址（`<base>/oauth/callback`）。null 表示手填值为空；
   *  是否自动派生由 source/effective 字段表达，不能用本字段覆盖。 */
  oauthRedirectBase: string | null;
  /** 实际生效的 http(s) 回跳基址；null = 本机回环的手工粘贴流程。 */
  effectiveOAuthRedirectBase: string | null;
  oauthRedirectBaseSource: OAuthRedirectBaseSource;
  /** Outbound HTTP(S) proxy for botmux's own downloads (binary self-update
   *  from GitHub Releases), null = unset ⇒ falls back to HTTPS_PROXY /
   *  HTTP_PROXY. See global-config `httpProxy`. */
  httpProxy: string | null;
  /** Configured schedule-task timezone override (IANA), or null when unset
   *  ⇒ the scheduler follows `hostTimeZone`. */
  scheduleTimeZone: string | null;
  /** Host's auto-detected local zone (e.g. 'America/Los_Angeles'). */
  hostTimeZone: string;
  /** The TRUE effective zone the scheduler fires/displays in = scheduleTimeZone()
   *  (env `BOTMUX_SCHEDULE_TIMEZONE` → config → host). The UI must use THIS for
   *  "currently effective" — never reconstruct it from configured||host, which
   *  ignores the env override. */
  effectiveScheduleTimeZone: string;
}

async function validateCodexNotifierTargetBotAppId(
  appId: string,
  options: { requireReady?: boolean } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const bot = loadBotConfigs().find(candidate => candidate.larkAppId === appId);
    if (!bot) return { ok: false, error: 'codexNotifier_target_unknown' };
    if (bot.cliId !== 'codex' && bot.cliId !== 'codex-app') {
      return { ok: false, error: 'codexNotifier_target_cli_unsupported' };
    }
    if (!(bot.allowedUsers ?? []).some(user => typeof user === 'string' && user.trim())) {
      return { ok: false, error: 'codexNotifier_target_owner_missing' };
    }
    if (options.requireReady !== true) return { ok: true };
    const daemon = registry.list().find(candidate => candidate.larkAppId === appId);
    if (!daemon) return { ok: false, error: 'codexNotifier_target_daemon_offline' };
    const resolvedOwners = daemon.resolvedAllowedUsers ?? [];
    if (!hasResolvedCodexNotifierRecipient(resolvedOwners)) {
      return { ok: false, error: 'codexNotifier_target_owner_unverified' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'codexNotifier_target_unknown' };
  }
}

type SettingsBotSnapshot = {
  configs: readonly BotConfig[];
  nameOf: ReturnType<typeof dashboardBotNameLookup>;
  onlineByAppId: ReadonlyMap<string, import('./dashboard/registry.js').DaemonInfo>;
};

/** One parsed bots.json + display-name + registry snapshot for every bot picker
 * in a settings response. loadBotConfigsCached still reads the current text, so
 * an external write is visible immediately without paying four full parses. */
function settingsBotSnapshot(): SettingsBotSnapshot {
  let configs: readonly BotConfig[] = [];
  try { configs = loadBotConfigsCached(); } catch { /* settings remain readable with empty pickers */ }
  return {
    configs,
    nameOf: dashboardBotNameLookup(configs),
    onlineByAppId: new Map(registry.list().map(bot => [bot.larkAppId, bot] as const)),
  };
}

function codexNotifierBotOptions(snapshot: SettingsBotSnapshot): ResolvedDashboardSettings['codexNotifier']['botOptions'] {
  const { configs, nameOf, onlineByAppId } = snapshot;
  return configs
    .filter(bot => bot.cliId === 'codex' || bot.cliId === 'codex-app')
    .map(bot => {
      const resolvedOwners = onlineByAppId.get(bot.larkAppId)?.resolvedAllowedUsers ?? [];
      return {
        larkAppId: bot.larkAppId,
        botName: nameOf(bot.larkAppId) ?? bot.name ?? null,
        cliId: onlineByAppId.get(bot.larkAppId)?.cliId ?? bot.cliId,
        ...resolveCodexNotifierRecipientView(bot.allowedUsers, resolvedOwners),
      };
    });
}

/** Validate an overload-alert notifier bot. Unlike codexNotifier this is NOT
 *  codex-only — any non-apiOnly bot that can resolve an admin recipient works.
 *  On enable (requireReady) the target daemon must be online, else the alert
 *  can't be delivered (this feature is best-effort, no outbox). */
async function validateHostOverloadAlertTargetBotAppId(
  appId: string,
  options: { requireReady?: boolean } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const bot = loadBotConfigs().find(candidate => candidate.larkAppId === appId);
    if (!bot) return { ok: false, error: 'hostOverloadAlert_target_unknown' };
    if (bot.apiOnly === true) return { ok: false, error: 'hostOverloadAlert_target_apiOnly' };
    if (!(bot.allowedUsers ?? []).some(user => typeof user === 'string' && user.trim())) {
      return { ok: false, error: 'hostOverloadAlert_target_owner_missing' };
    }
    if (options.requireReady !== true) return { ok: true };
    const daemon = registry.list().find(candidate => candidate.larkAppId === appId);
    if (!daemon) return { ok: false, error: 'hostOverloadAlert_target_offline' };
    const resolvedOwners = daemon.resolvedAllowedUsers ?? [];
    if (!hasResolvedCodexNotifierRecipient(resolvedOwners)) {
      return { ok: false, error: 'hostOverloadAlert_target_owner_missing' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'hostOverloadAlert_target_unknown' };
  }
}

function hostOverloadAlertBotOptions(snapshot: SettingsBotSnapshot): ResolvedDashboardSettings['hostOverloadAlert']['botOptions'] {
  const { configs, nameOf, onlineByAppId } = snapshot;
  return configs
    .filter(bot => bot.apiOnly !== true) // apiOnly bots can't send Feishu messages
    .map(bot => {
      const resolvedOwners = onlineByAppId.get(bot.larkAppId)?.resolvedAllowedUsers ?? [];
      return {
        larkAppId: bot.larkAppId,
        botName: nameOf(bot.larkAppId) ?? bot.name ?? null,
        cliId: onlineByAppId.get(bot.larkAppId)?.cliId ?? bot.cliId,
        apiOnly: bot.apiOnly === true,
        ...resolveCodexNotifierRecipientView(bot.allowedUsers, resolvedOwners),
      };
    });
}

function personalSubstituteBotOptions(
  snapshot: SettingsBotSnapshot,
): ResolvedDashboardSettings['personalSubstitute']['botOptions'] {
  const { configs, nameOf, onlineByAppId } = snapshot;
  const personal = readGlobalConfig().personalSubstitute;
  return configs.filter(bot => bot.apiOnly !== true).map(bot => {
    const defaultOwnerTarget = botPersonalSubstituteOwnerTarget(bot, onlineByAppId.get(bot.larkAppId));
    return {
      larkAppId: bot.larkAppId,
      botName: nameOf(bot.larkAppId) ?? bot.name ?? null,
      cliId: onlineByAppId.get(bot.larkAppId)?.cliId ?? bot.cliId,
      online: onlineByAppId.has(bot.larkAppId),
      legacyReplyAsOwner: bot.substituteMode?.replyAsOwner === true,
      readOnlySupported: substituteReadOnlySupportReason(bot) === undefined,
      guestGuardSupported: guestGuardSupport(bot).ok,
      guestToolPolicy: resolveGuestToolPolicy(bot, personal),
      sandbox: bot.sandbox,
      ownerGroupFollow: { enabled: bot.ownerGroupFollow?.enabled === true },
      ...(defaultOwnerTarget ? { defaultOwnerTarget } : {}),
    };
  });
}

async function validatePersonalSubstituteTarget(
  appId: string,
  personal: PersonalSubstituteGlobalConfig,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const bot = loadBotConfigs().find(candidate => candidate.larkAppId === appId);
    if (!bot) return { ok: false, error: 'personalSubstitute_target_unknown' };
    return validatePersonalSubstituteTargetBot(bot, personal);
  } catch {
    return { ok: false, error: 'personalSubstitute_target_unknown' };
  }
}

/** Bots that can take part in a dispatch on this host (apiOnly bots cannot
 *  post into a chat, so they are neither source nor target). */
function scheduleBotGrantBotOptions(snapshot: SettingsBotSnapshot): ResolvedDashboardSettings['scheduleBotGrants']['botOptions'] {
  const { configs, nameOf } = snapshot;
  return configs
    .filter(bot => bot.apiOnly !== true)
    .map(bot => ({
      larkAppId: bot.larkAppId,
      botName: nameOf(bot.larkAppId) ?? bot.name ?? null,
    }));
}

/** Local host bots selectable as the task-routing CLI one-shot semantic matcher. */
function taskRoutingMatcherBotOptions(snapshot: SettingsBotSnapshot): ResolvedDashboardSettings['taskRouting']['botOptions'] {
  const { configs, nameOf, onlineByAppId } = snapshot;
  return configs.map(bot => ({
    larkAppId: bot.larkAppId,
    botName: nameOf(bot.larkAppId) ?? bot.name ?? null,
    cliId: onlineByAppId.get(bot.larkAppId)?.cliId ?? bot.cliId,
    online: onlineByAppId.has(bot.larkAppId),
    oneShotAllowed: oneShotTitleAllowed(bot),
  }));
}

function normalizeVcMeetingAgentRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

function compactVcMeetingAgentEntry(entry: Record<string, unknown>, next: Record<string, unknown>): void {
  if (Object.keys(next).length > 0) entry.vcMeetingAgent = next;
  else delete entry.vcMeetingAgent;
}

function refreshLocalVcMeetingAgentConfig(appId: string): void {
  try {
    const latest = loadBotConfigs().find(bot => bot.larkAppId === appId);
    const live = getBot(appId);
    live.config.vcMeetingAgent = latest?.vcMeetingAgent as VcMeetingAgentConfig | undefined;
  } catch {
    // This dashboard process may not host the target bot daemon.
  }
}

/**
 * The dashboard's one appId → bot display-name lookup (services/bot-display-name.ts):
 * bots.json displayName > live descriptor name > bots-info.json Feishu name.
 * Built per request. It never invents a name from bots.json `name` (PM2
 * suffix) or cliId; a few pickers / recovery rows still use `name` as their
 * own last-resort label for a bot whose Feishu name was never learned.
 */
function dashboardBotNameLookup(configs?: readonly BotConfig[]): (larkAppId: string) => string | undefined {
  let cfgs: readonly BotConfig[] = configs ?? [];
  if (!configs) {
    try { cfgs = loadBotConfigsCached(); } catch { /* setup can render before bots.json exists */ }
  }
  return createBotDisplayNameLookup({
    configs: cfgs,
    liveName: (appId) => registry.getByAppId(appId)?.botName,
    dataDir: config.session.dataDir,
  });
}

/**
 * Whether this host has a Feishu fleet: bots.json lists at least one bot. A
 * missing registry (a WeCom-only host) counts as no fleet; an unreadable or
 * malformed one counts as a fleet, so provider fallbacks stay off when unsure.
 */
function fleetBotsConfigured(): boolean {
  try {
    return loadBotConfigsCached().length > 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT';
  }
}

/** Workflow run view names (online and offline bots alike). */
function v3RunBotNameResolver(): (larkAppId: string) => string | undefined {
  return dashboardBotNameLookup();
}

function vcMeetingConsumerProfilesApiDeps(): VcMeetingConsumerProfilesApiDeps {
  // Persisted Feishu-probed names, so an OFFLINE bot still shows its friendly
  // name in the agent dropdown instead of falling back to the raw appId. The
  // live registry only knows online bots; bots-info.json is written when a bot
  // is probed and survives across restarts. Built once per deps construction.
  const nameOf = dashboardBotNameLookup();
  return {
    readCatalog: readVcMeetingSharedConsumerCatalogSnapshot,
    updateCatalog: input => runDurableConfigMutation({
      scope: 'global',
      path: globalConfigPath(),
      mutation: async _boundPath => updateVcMeetingSharedConsumerCatalog(input),
    }),
    loadBotConfigs,
    effectiveDefaultWorkingDir,
    onlineBotName: appId => nameOf(appId),
    isOnline: appId => !!registry.getByAppId(appId),
    adapterReliableTurnTerminal: bot => {
      if (!bot.cliId) return false;
      try {
        const backendType = resolvePairedSpawnBackendType(
          bot.cliId,
          undefined,
          bot.backendType,
          config.daemon.backendType,
        );
        const sessionEnv = resolveSessionEnv({ bot, backendType }).env;
        return cliAdapterHasReliableTurnTerminal(bot.cliId, bot.cliPathOverride, sessionEnv);
      } catch {
        return false;
      }
    },
    managedSideEffectEligible: bot => evaluateVcMeetingConsumerIsolation({
      sandbox: bot.sandbox === 'readonly' ? false : bot.sandbox,
      platform: process.platform,
      backendType: resolvePairedSpawnBackendType(
        bot.cliId ?? config.daemon.cliId,
        undefined,
        bot.backendType,
        config.daemon.backendType,
      ),
    }).ok,
    sandboxIsolated: bot => {
      const decision = evaluateVcMeetingConsumerIsolation({
        sandbox: bot.sandbox === 'readonly' ? false : bot.sandbox,
        platform: process.platform,
        backendType: resolvePairedSpawnBackendType(
          bot.cliId ?? config.daemon.cliId,
          undefined,
          bot.backendType,
          config.daemon.backendType,
        ),
      });
      return decision.ok && decision.isolated;
    },
    reloadDaemons: reloadVcMeetingBotConfigOnDaemons,
    applyBotOutputPolicy: async (patch) => {
      const res = await rmwBotEntry(patch.appId, (entry) => {
        const vc = (entry.vcMeetingAgent && typeof entry.vcMeetingAgent === 'object' && !Array.isArray(entry.vcMeetingAgent))
          ? entry.vcMeetingAgent
          : {};
        // 「接收会议事件」开关。VC 对每个连着飞书的 bot 默认可用，`enabled: false`
        // 才是显式退出——所以打开时删掉这个 key 回到默认，而不是写 `enabled: true`。
        applyVcMeetingInviterPolicyPatch(vc, patch.inviterManagementEnabled);
        applyVcMeetingListenerChatPolicyPatch(vc, patch.listenerChatPolicy);
        if (patch.vcEnabled) delete vc.enabled;
        else vc.enabled = false;
        const consumer = (vc.meetingConsumer && typeof vc.meetingConsumer === 'object' && !Array.isArray(vc.meetingConsumer))
          ? vc.meetingConsumer
          : {};
        if (patch.textOutputPolicy === null) delete consumer.textOutputPolicy;
        else consumer.textOutputPolicy = patch.textOutputPolicy;
        if (patch.voiceOutputPolicy === null) delete consumer.voiceOutputPolicy;
        else consumer.voiceOutputPolicy = patch.voiceOutputPolicy;
        // per-bot 默认角色:null/空 = 跟随全局默认(删 key);否则写 catalogDefaultConsumerId。
        if (patch.catalogDefaultConsumerId === null || patch.catalogDefaultConsumerId === '') {
          delete consumer.catalogDefaultConsumerId;
        } else {
          consumer.catalogDefaultConsumerId = patch.catalogDefaultConsumerId;
        }
        if (Object.keys(consumer).length > 0) vc.meetingConsumer = consumer;
        else delete vc.meetingConsumer;
        const rtv = (vc.realtimeVoice && typeof vc.realtimeVoice === 'object' && !Array.isArray(vc.realtimeVoice))
          ? vc.realtimeVoice
          : {};
        // 实时语音能力默认开启（未配 = 开）。所以「勾上」= 回到默认，删掉 enabled key
        // （避免写死 true，与其它默认字段的处理一致）；「取消勾选」= 必须写显式 false
        // 才能真正关掉（保留其它 realtimeVoice 设置如采样率）。
        if (patch.realtimeVoiceEnabled) {
          delete rtv.enabled;
        } else {
          rtv.enabled = false;
        }
        if (Object.keys(rtv).length > 0) vc.realtimeVoice = rtv;
        else delete vc.realtimeVoice;
        entry.vcMeetingAgent = vc;
        return { write: true, result: undefined };
      });
      return res.ok ? { ok: true } : { ok: false, reason: res.reason };
    },
  };
}

async function reloadVcMeetingBotConfigOnDaemons(appIds: string[]): Promise<void> {
  const unique = [...new Set(appIds.filter(Boolean))];
  for (const appId of unique) refreshLocalVcMeetingAgentConfig(appId);
  await Promise.all(unique.map(async appId => {
    const d = registry.getByAppId(appId);
    if (!d) return;
    await fetchDaemonIpc(d.ipcPort, '/api/bot-config/reload', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }));
}

/** Best-effort live OpenAPI reconciliation for every online Bot daemon. The
 *  30-second daemon heartbeat remains the fallback for an unreachable peer. */
async function broadcastOpenApiTransportReload(): Promise<void> {
  await Promise.all(registry.list().map(async daemon => {
    await fetchDaemonIpc(daemon.ipcPort, '/api/bot-config/reload', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }));
}

/**
 * Fetch the set of actually granted scopes for a bot app via Feishu Open API.
 * Used after automateOpenPlatformSetup to verify that VC meeting scopes were
 * actually applied (not just "requested").
 */
async function fetchGrantedScopesForBot(bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'apiOnly' | 'clientAssertion' | 'openApiBaseUrl' | 'larkTransport'>): Promise<{ ok: true; granted: Set<string> } | { ok: false; error: string }> {
  // Core-only (apiOnly) bots have no real Feishu credentials — refuse the
  // application fetch outright rather than dialing with a synthetic identity.
  if (bot.apiOnly === true) {
    return { ok: false, error: 'api_only_bot_has_no_feishu_credentials' };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);
  const executor = createLarkRequestExecutor(larkRequestIdentityFromBot(bot));
  try {
    const prepared = await executor.prepare({ signal: ac.signal, timeoutMs: 10_000 });
    if (!prepared.ok) {
      return { ok: false, error: credentialPreparationError(prepared) ?? 'tenant_access_token unavailable' };
    }
    const infoData = await executor.requestJson<any>({
      path: `/open-apis/application/v6/applications/${encodeURIComponent(bot.larkAppId)}`,
      params: { lang: 'zh_cn' },
      signal: ac.signal,
    });
    if (infoData?.code === 99991672) {
      return { ok: false, error: 'missing application:application:self_manage' };
    }
    if (infoData?.code !== 0) {
      return { ok: false, error: `scope_check_failed: code=${infoData?.code ?? '?'} msg=${infoData?.msg ?? ''}` };
    }
    const scopesRaw: any[] =
      infoData.data?.app?.scopes
      ?? infoData.data?.application?.scopes
      ?? infoData.data?.scopes
      ?? [];
    const granted = new Set(
      scopesRaw.map((s: any) => typeof s === 'string' ? s : s?.scope).filter(Boolean) as string[],
    );
    return { ok: true, granted };
  } catch (err: any) {
    const classified = classifyLarkRequestError(err);
    return {
      ok: false,
      error: ac.signal.aborted
        ? 'timeout'
        : classified.proxyError
          ? `hosted_proxy_error: ${classified.proxyError}`
          : `${err?.message ?? err}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Validate that a bot has the required VC meeting scopes granted.
 * Checks both VC_MEETING_FEATURE_SCOPES and (if realtime voice is on under the
 * brand/default rules, and the vcMeetingAgent master switch is not explicitly off)
 * VC_MEETING_REALTIME_VOICE_SCOPES. On Lark, scopes its developer console does not
 * offer are reported as a platform limit (`larkUnavailable`), not as missing.
 */
async function validateVcMeetingScopesForBot(bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'apiOnly' | 'clientAssertion' | 'vcMeetingAgent' | 'openApiBaseUrl' | 'larkTransport'>): Promise<{ ok: true } | { ok: false; error: string; larkUnavailable?: true }> {
  const result = await fetchGrantedScopesForBot(bot);
  if (!result.ok) return { ok: false, error: result.error };
  return checkVcMeetingPreflightScopes(
    bot.brand === 'lark' ? 'lark' : 'feishu',
    bot.vcMeetingAgent?.realtimeVoice?.enabled,
    result.granted,
    bot.vcMeetingAgent?.enabled,
  );
}

/**
 * Wait for FeishuLoginManager to produce a QR code after start().
 * The start() method returns immediately with status='starting'; the QR code
 * is set asynchronously in the onQrCode callback. Poll until qrDataUrl appears
 * or we hit the timeout.
 */
async function waitForFeishuLoginQr(timeoutMs = 8_000, intervalMs = 200): Promise<string | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = feishuLogin.get();
    if (snap?.qrDataUrl) return snap.qrDataUrl;
    // Also stop waiting if login already failed
    if (snap?.status === 'failed' || snap?.status === 'success') return null;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return null;
}

/**
 * 让某个 bot 具备「收会议事件 + 以 bot 身份入会」的开放平台前置条件。
 *
 * 这是全局「会议事件接收 Bot」下拉退役后留下的唯一实质工作：那个下拉真正干的事
 * 不是「选一个人来监听」（daemon 侧早已改成谁收到谁处理），而是顺手替被选中的 bot
 * 开权限、订事件、装 larkCliProfile。所以下拉删掉，这段保留，改成按 bot 手动触发
 * 的一次性动作（Dashboard 的「配置权限」按钮）——不能在勾选开关时自动跑：
 * 「接收会议事件」默认就是开的，压根没有 off→on 的跃迁可挂；也不能在页面加载时
 * 对整个 fleet 跑，47 个 bot 就是 94 次开放平台调用。
 *
 * 与旧实现的关键差异：这里**只做前置条件**，绝不再往 meetingConsumer 里塞默认角色。
 * 旧的 seedVcMeetingDefaultConsumerProfile 会把「另一个 bot」的 appId 焊进预设，
 * 正是「拉 A 进会却把 B 拉进群」的源头。
 */
async function preflightVcMeetingBot(appId: string): Promise<{ ok: true } | { ok: false; error: string; feishuLoginQr?: string }> {
  const targetAppId = appId?.trim() || null;
  if (!targetAppId) return { ok: false, error: 'vcMeetingBot_preflight_missing_appId' };

  let bots: BotConfig[];
  try {
    bots = loadBotConfigs();
  } catch (err: any) {
    return { ok: false, error: `vcMeetingBot_preflight_config_unavailable: ${err?.message ?? err}` };
  }
  const bot = bots.find(b => b.larkAppId === targetAppId);
  if (!bot) return { ok: false, error: 'vcMeetingBot_preflight_bot_not_found' };
  // apiOnly bot 结构上就收不到飞书事件，别让它把 automateOpenPlatformSetup /
  // 开放平台裸 fetch 跑起来（写边界拦住，手搓 POST 也进不去）。
  if (bot.apiOnly === true) return { ok: false, error: 'vcMeetingBot_preflight_api_only' };

  // VC bot 入会命令(vc +meeting-join/events/message-send --as bot)要求
  // lark-cli >= MIN_LARK_CLI_VERSION_FOR_VC_BOT；更老的版本会以
  // "this command only supports: user" 静默拒绝 `--as bot`。
  // 用户显式点击配置权限时重新探测，避免刚安装/升级后仍吃到 TTL 空快照。
  const larkCli = await checkLarkCliVersion({ force: true });
  if (!larkCli) {
    return { ok: false, error: 'vcMeetingBot_preflight_larkCli_not_found: 未检测到 lark-cli，请先安装 `npm i -g @larksuite/cli`' };
  }
  if (!larkCli.meetsVcBotRequirement) {
    return {
      ok: false,
      error: `vcMeetingBot_preflight_larkCli_too_old: 当前 lark-cli ${larkCli.version} 不支持 VC bot 入会，需要 >= ${MIN_LARK_CLI_VERSION_FOR_VC_BOT}。请运行 \`npm i -g @larksuite/cli@latest\` 升级`,
    };
  }

  // 开放平台自动化只支持 feishu.cn；`brand: 'lark'` 的 bot 跳过自动化，但仍然校验
  // 权限是否已具备，免得报「配置好了」其实收不到事件。
  const brand = bot.brand === 'lark' ? 'lark' : 'feishu';
  if (brand === 'lark') {
    logger.info(`[vc-agent] skipping open-platform automation for lark-brand bot ${targetAppId} (feishu.cn only)`);
    const scopeCheck = await validateVcMeetingScopesForBot(bot);
    if (!scopeCheck.ok) {
      const code = scopeCheck.larkUnavailable ? 'vcMeetingBot_preflight_lark_scope_unavailable' : 'vcMeetingBot_preflight_missing_scopes';
      return { ok: false, error: `${code}: ${scopeCheck.error}` };
    }
  } else {
    try {
      const { result, deferredPersistWarning } = await withOpenPlatformAppLock(targetAppId, async () => {
        const result = await automateOpenPlatformSetup({
          appId: targetAppId,
          brand,
          maxWaitMs: 5_000,
          preserveExternalEventMode: true,
          ...approvalAutomationOptionsForBot(bot),
          onStatus: (msg) => logger.info(`[vc-agent] scope auto-import: ${msg}`),
        });
        let deferredPersistWarning = '';
        if (result.approvalDeferredScopes?.length) {
          const persisted = await persistNewApprovalDeferredScopes(targetAppId, result.approvalDeferredScopes, {
            onCommitted: buckets => {
              bot.approvalDeferredScopes = mergeApprovalDeferredScopeBuckets(bot.approvalDeferredScopes, buckets);
            },
          });
          if (!persisted.ok) {
            deferredPersistWarning = `；暂缓记录写入 bots.json 失败（${persisted.reason}），下次运行仍会重试`;
            logger.warn(`[vc-agent] failed to persist approval-deferred scopes for ${targetAppId}: ${persisted.reason}`);
          }
        }
        return { result, deferredPersistWarning };
      });
      if (result.ok) {
        const deferredNotice = result.approvalDeferredScopes?.length
          ? `本次有 ${result.approvalDeferredScopes.length} 项权限因需人工审批被暂缓，尚未开通；请到 ${buildApprovalConsoleUrl(targetAppId, brand)} 手动申请${deferredPersistWarning}`
          : '';
        logger.info(`[vc-agent] auto-imported ${result.scopeCount} scopes, subscribed ${result.subscribedEventCount} events for bot ${targetAppId}`);
        if (deferredNotice) logger.warn(`[vc-agent] ${deferredNotice}`);
        if (result.scopeWarning) logger.warn(`[vc-agent] scope import warning: ${result.scopeWarning}`);
        if (result.eventWarning) logger.warn(`[vc-agent] event subscription warning: ${result.eventWarning}`);
        // 自动化「成功」不等于权限真开了：internal scope/update 可能静默跳过本租户
        // 不可用的 scope。必须回读一次，否则会给用户一个「已配置」的假绿灯。
        const scopeCheck = await validateVcMeetingScopesForBot(bot);
        if (!scopeCheck.ok) {
          return {
            ok: false,
            error: `vcMeetingBot_preflight_missing_scopes_after_auto: ${scopeCheck.error}。${result.versionPendingReview
              // 版本停在企业审核时权限还没生效，此时「手动开通」既做不到也不必要。
              ? `新版本 ${result.pendingReviewAppVersion ?? result.versionId ?? ''} 已提交，正在等待企业管理员审核，`
                + '审核通过后权限才生效，届时再重试（审批进度可在飞书「审批」里查看）。'
              : '请到开放平台手动开通 VC 会议权限后重试。'}${deferredNotice ? `。${deferredNotice}` : ''}`,
          };
        }
        // 事件订阅同样关键：缺任一 VC 事件都收不到会议邀请(用 missingVcEvents 判定,
        // 总 count 无法区分缺的是不是 VC)。
        const eventGateError = vcListenerEventGateError(result);
        if (eventGateError) {
          return {
            ok: false,
            error: `vcMeetingBot_preflight_event_subscribe_failed: ${eventGateError}，bot 无法接收会议邀请事件。请到开放平台手动订阅 VC 会议事件后重试。`,
          };
        }
      } else {
        const reason = result.reason;
        // 登录/会话类失败是硬失败：没有有效的开放平台会话就无从自动配置，直接把
        // 扫码二维码回给前端。
        if (
          reason === 'missing_session'
          || reason === 'invalid_session'
          || reason === 'missing_csrf'
          || reason === 'qr_expired'
          || reason === 'timeout'
          || reason === 'login_failed'
        ) {
          feishuLogin.start();
          // start() 立刻返回 status='starting'，二维码是在 onQrCode 里异步塞进去的；
          // 稍等一下拿到再回，前端才能直接内联展示而不是只给一句错误。
          const qrDataUrl = await waitForFeishuLoginQr();
          const hint = '请用飞书扫码完成开放平台登录，登录后重新点「配置权限」即可自动开通';
          return {
            ok: false,
            error: `vcMeetingBot_preflight_scope_auto_import_failed: ${reason}: ${hint}`,
            feishuLoginQr: qrDataUrl ?? undefined,
          };
        }
        if (reason === 'external_http_delivery') {
          return {
            ok: false,
            error: `vcMeetingBot_preflight_external_http_delivery: ${result.message}`,
          };
        }
        // 非登录类失败(网络、api_error 等)是 best-effort，不因此判死；但权限与事件
        // 订阅仍然要回读确认，否则等于谎报配置成功。
        logger.warn(`[vc-agent] open-platform automation failed for ${targetAppId}: ${reason}: ${result.message}`);
        const scopeCheck = await validateVcMeetingScopesForBot(bot);
        if (!scopeCheck.ok) {
          // 「应用正在审核中」时**手动也开不了**：审核期间开放平台锁定配置写入，连
          // scope/update 都拒（实测 code=10046）。给「请手动开通」这种做不到的建议
          // 比不给更糟。审批可能正常排队等企业管理员处理，也可能被版本里需企业管理员审批的
          // 敏感权限或配置不合规卡住：先看审批进度，长期不动再取消敏感权限或修配置后撤回重提。
          const advice = reason === 'app_under_review'
            ? '该应用有一个版本正在等待企业管理员审核，配置写入被锁（手动开通同样会被拒），审批进度可在飞书「审批」里查看，审核通过后再重试。'
              + '若审批长时间没有进展或被驳回，通常是版本里有需要企业管理员审批的权限（例如用户身份的 im:resource），'
              + '或权限数据范围默认成「全部/全员」等配置问题：在开放平台这一版的版本详情里取消用不到的敏感权限，'
              + '或修好配置后撤回该版本重提，再重试。'
            : '请手动开通后重试。';
          return {
            ok: false,
            error: `vcMeetingBot_preflight_missing_scopes: ${scopeCheck.error}。自动化配置失败(${reason})且权限未满足，${advice}`,
          };
        }
        const eventGateError = vcListenerEventGateError(result);
        if (eventGateError) {
          return {
            ok: false,
            error: `vcMeetingBot_preflight_event_subscribe_failed: ${eventGateError}，bot 无法接收会议邀请事件。自动化配置失败(${reason})，请手动订阅 VC 会议事件后重试。`,
          };
        }
      }
    } catch (err: any) {
      logger.warn(`[vc-agent] open-platform automation error for ${targetAppId}: ${err?.message ?? err}`);
    }
  }

  // 唯一的落盘：补一个默认 larkCliProfile。既不写 enabled(默认就是接收)，也不碰
  // meetingConsumer——角色预设归 fleet 共享目录管，这里不产生任何 per-bot 预设。
  let changed = false;
  try {
    const path = requireConfigPath();
    await runDurableConfigMutation({
      scope: 'bots',
      path,
      mutation: async boundPath => {
        await withFileLock(boundPath, async () => {
          const raw = await readRawConfig(boundPath);
          const idx = findEntryIndex(raw, targetAppId);
          if (idx < 0) throw new Error('bot_not_in_config');
          const entry = raw[idx] as Record<string, unknown>;
          const next = normalizeVcMeetingAgentRecord(entry.vcMeetingAgent);
          if (next.larkCliProfile) return;
          next.larkCliProfile = targetAppId;
          compactVcMeetingAgentEntry(entry, next);
          // 落盘前整份校验，和 daemon bootstrap 保持对称，避免 Dashboard 写出非法 registry。
          parseBotConfigsFromText(JSON.stringify(raw));
          await writeRawConfigAtomic(boundPath, raw);
          changed = true;
        });
      },
    });
  } catch (err: any) {
    return { ok: false, error: `vcMeetingBot_preflight_config_write_failed: ${err?.message ?? err}` };
  }

  if (changed) await reloadVcMeetingBotConfigOnDaemons([targetAppId]);

  return { ok: true };
}

function resolveDashboardSettings(): ResolvedDashboardSettings {
  const global = readGlobalConfig();
  const dashboard = global.dashboard ?? {};
  // 展示值与所有链接派生点同源：已绑定且未显式 false 才为 true（缺省随绑定默认开）。
  // 同一个布尔再传给 OAuth 回调派生，保证设置开关、回调基址与实际链接口径一致。
  const remoteAccess = isRemoteAccessEnabled();
  const oauthRedirect = resolveOAuthRedirectBase({ global, remoteAccess });
  const codexNotifier = resolveCodexNotifierConfig();
  const botSnapshot = settingsBotSnapshot();
  const codexNotifierBots = codexNotifierBotOptions(botSnapshot);
  const codexNotifierState = readCodexNotifierWorkerState(config.session.dataDir);
  const larkCli = getLarkCliVersionSnapshot();
  const personalSubstitute = global.personalSubstitute;
  const personalTarget = botSnapshot.configs.find(bot => bot.larkAppId === personalSubstitute?.targetBotAppId);
  const deploymentIdentity: Pick<import('./services/deployment-identity.js').DeploymentIdentity, 'ownerUnionId' | 'ownerName'>
    = peekDeploymentIdentity(config.session.dataDir) ?? {};
  return {
    ...resolveGroupCreationSettings(global),
    // Default ON — only an explicit stored false disables (matches the resolver
    // core/bot-to-bot-serial-input.ts and the settings-write storage convention).
    botToBotSerialInput: global.botToBotSerialInput !== false,
    botLoopBreaker: resolveBotLoopBreaker({ global: global.botLoopBreaker }),
    worktreeRoot: global.worktreeRoot ?? '',
    sessionTmpRoot: global.sessionTmpRoot ?? '',
    sessionTmpIdleMaxDays: global.sessionTmpIdleMaxDays ?? 0,
    larkOpenApiBaseUrls: {
      feishu: global.larkOpenApiBaseUrls?.feishu ?? '',
      lark: global.larkOpenApiBaseUrls?.lark ?? '',
    },
    publicReadOnly: dashboard.publicReadOnly ?? config.dashboard.publicReadOnly,
    trustLocalPeer: dashboard.trustLocalPeer ?? config.dashboard.trustLocalPeer,
    openTerminalInFeishu: dashboard.openTerminalInFeishu === true,
    sidebarLinkDomains: dashboard.sidebarLinkDomains ?? [],
    taskProgressInCard: dashboard.taskProgressInCard === true,
    taskProgressMinSteps: dashboard.taskProgressMinSteps ?? 3,
    enableLocalCliOpen: dashboard.enableLocalCliOpen === true,
    localCliOpenMode: dashboard.localCliOpenMode ?? 'attach',
    sessionTitleMode: dashboard.sessionTitleMode ?? DEFAULT_SESSION_TITLE_MODE,
    chatBotDiscovery: dashboard.chatBotDiscovery !== false, // default ON
    codexRpcInput: dashboard.codexRpcInput === true, // default OFF until live-verified
    autoUpgradeCodexSessions: dashboard.autoUpgradeCodexSessions === true, // default OFF until live-verified
    terminalEffortWriteback: dashboard.terminalEffortWriteback === true,
    reapOrphanTmuxServers: dashboard.reapOrphanTmuxServers === true, // default OFF: automatic process kill, explicit opt-in
    tmuxOrphanSessionSweep: dashboard.tmuxOrphanSessionSweep !== false, // default ON report-only; explicit false disables
    tmuxOrphanSessionBareWrapperKill: dashboard.tmuxOrphanSessionBareWrapperKill === true, // default OFF narrow kill
    // default ON — only an explicit stored false disables (matches config.ts getter)
    bypassCodexHookTrust: dashboard.bypassCodexHookTrust !== false,
    hideCodexRateLimitModelNudge: dashboard.hideCodexRateLimitModelNudge !== false,
    // default ON — machine-wide footer brand signature switch; only an explicit
    // stored false suppresses brand rendering for every bot (matches bot-registry).
    cardBrandLabel: dashboard.cardBrandLabel !== false,
    // default ON — only an explicit stored false disables (matches config.ts getter)
    stuckCardInitiatorKeys: dashboard.stuckCardInitiatorKeys !== false,
    modelQueueNotify: dashboard.modelQueueNotify === true,
    codexNotifier: {
      enabled: codexNotifier.enabled,
      targetBotAppId: codexNotifier.targetBotAppId ?? null,
      notifyWhen: codexNotifier.notifyWhen,
      platformSupported: process.platform === 'darwin',
      hookInstalled: isCodexNotifierHookInstalled(),
      botOptions: codexNotifierBots,
      targetDaemonOnline: !!codexNotifier.targetBotAppId
        && registry.list().some(bot => bot.larkAppId === codexNotifier.targetBotAppId),
      pendingCount: listCodexNotifierOutbox(config.session.dataDir).length,
      workerOnline: isCodexNotifierWorkerStateFresh(codexNotifierState),
      lastError: codexNotifierState?.lastError ?? null,
    },
    hostOverloadAlert: {
      enabled: global.hostOverloadAlert?.enabled === true,
      targetBotAppId: global.hostOverloadAlert?.targetBotAppId ?? null,
      enterLoadRatio: global.hostOverloadAlert?.enterLoadRatio ?? DEFAULT_OVERLOAD_THRESHOLDS.enterLoadRatio,
      enterMemUsedFrac: global.hostOverloadAlert?.enterMemUsedFrac ?? DEFAULT_OVERLOAD_THRESHOLDS.enterMemUsedFrac,
      botOptions: hostOverloadAlertBotOptions(botSnapshot),
      targetDaemonOnline: !!global.hostOverloadAlert?.targetBotAppId
        && registry.list().some(bot => bot.larkAppId === global.hostOverloadAlert?.targetBotAppId),
    },
    personalSubstitute: {
      ...personalSubstitute,
      // Only outbound has a wire default. Missing inbound preserves legacy WS.
      transport: personalSubstituteTransport(personalSubstitute),
      revision: personalSubstituteRevision(personalSubstitute),
      enabled: personalSubstitute?.enabled === true,
      targetBotAppId: personalSubstitute?.targetBotAppId ?? null,
      enableGroup: personalSubstitute?.enableGroup !== false,
      enableDm: personalSubstitute?.enableDm !== false,
      allowExternal: personalSubstitute?.allowExternal === true,
      replyMode: personalSubstitute?.replyMode ?? 'quote',
      replyFormat: personalSubstitute?.replyFormat ?? DEFAULT_PERSONAL_SUBSTITUTE_REPLY_FORMAT,
      // Leave the field absent for existing installations with legacy DM behavior.
      dmReplyMode: personalSubstitute?.dmReplyMode,
      disableControlCard: personalSubstitute?.disableControlCard === true,
      ownerDmStreamingCard: personalSubstitute?.ownerDmStreamingCard !== false
        && personalSubstitute?.disableControlCard !== true,
      requireMention: personalSubstitute?.requireMention !== false,
      triggerPrefixes: effectivePersonalSubstituteTriggerPrefixes(personalSubstitute),
      groupRequirePrefix: personalSubstitute?.groupRequirePrefix !== false,
      dmRequirePrefix: personalSubstitute?.dmRequirePrefix !== false,
      nativeP2pEnabled: personalSubstitute?.nativeP2pEnabled === true,
      nativeP2pReactionReceipts: personalSubstitute?.nativeP2pReactionReceipts !== false,
      nativeP2pReactionEmoji: personalSubstitute?.nativeP2pReactionEmoji ?? DEFAULT_NATIVE_P2P_REACTION_EMOJI,
      nativeP2pDoneReactionEmoji: personalSubstitute?.nativeP2pDoneReactionEmoji ?? DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI,
      ownerSendSignature: personalSubstitute?.ownerSendSignature ?? DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
      readOnlyTools: personalSubstitute?.readOnlyTools !== false,
      ...(personalSubstitute?.targets === undefined && personalTarget?.substituteMode?.targets
        ? { targets: structuredClone(personalTarget.substituteMode.targets) } : {}),
      botOptions: personalSubstituteBotOptions(botSnapshot),
      defaultOwnerTarget: deploymentPersonalSubstituteOwnerTarget(deploymentIdentity),
      legacyOwnerBotAppIds: botSnapshot.configs
        .filter(bot => bot.substituteMode?.replyAsOwner === true)
        .map(bot => bot.larkAppId),
    },
    noVisibleOutputHint: dashboard.noVisibleOutputHint === true, // default OFF; opt-in anti-resend guidance
    crossPrincipalInterruption: dashboard.crossPrincipalInterruption === true, // default OFF; opt-in cross-principal isolation
    recallSessionAction: dashboard.recallSessionAction === true, // default OFF; opt-in recall-triggered session actions
    scheduleBotGrants: {
      createEnabled: global.scheduleDelegation?.createEnabled === true, // default OFF
      selfManageEnabled: global.scheduleDelegation?.selfManageEnabled === true, // default OFF
      childOneShotEnabled: global.scheduleDelegation?.childOneShotEnabled === true, // default OFF
      grants: global.scheduleDelegation?.botGrants ?? [],
      ignoredCount: ignoredScheduleBotGrantCount(),
      botOptions: scheduleBotGrantBotOptions(botSnapshot),
    },
    vcMeetingAgent: {
      enabled: global.vcMeetingAgent?.enabled !== false,
      larkCliVersion: larkCli.value?.version ?? null,
      larkCliMeetsRequirement: larkCli.value?.meetsVcBotRequirement ?? false,
      larkCliProbePending: larkCli.pending,
      larkCliMinVersion: MIN_LARK_CLI_VERSION_FOR_VC_BOT,
    },
    repoPickerMode: global.repoPickerMode ?? 'all',
    maintenance: global.maintenance ?? {},
    localDevInstall: isLocalDevInstall(),
    // Same predicate the save-time validation uses (resolveAutoUpdateSupport), so
    // the UI can never render the toggle disabled while the backend would accept
    // it — or the reverse. A plain `tryResolveGlobalInstallPlan()` here reported
    // false for every compiled binary, because its package root is "/".
    autoUpdateSupported: dashboardAutoUpdateSupported(),
    whiteboard: { enabled: global.whiteboard?.enabled === true },
    workflow: {
      enabled: global.workflow?.enabled === true, // default OFF
      nodeExecutor: global.workflow?.nodeExecutor === 'bot' ? 'bot' : 'ephemeral', // default ephemeral
      handoffIdentity: global.workflow?.handoffIdentity === true, // default OFF
    },
    sessionCleanup: {
      archiveCodex: global.sessionCleanup?.archiveCodex === true,
      enabled: global.sessionCleanup?.enabled === true, // default OFF
      olderThanHours: resolveCleanupHours(global.sessionCleanup),
      intervalMinutes: resolveCleanupIntervalMs(global.sessionCleanup) / 60_000,
    },
    executionConcurrency: global.executionConcurrency ?? null,
    promptCache: global.promptCache ?? null,
    providerRecovery: global.providerRecovery ?? null,
    compiledWiki: global.compiledWiki ?? null,
    multiTopic: {
      enabled: global.multiTopic?.enabled === true, // default OFF
      taskTreeCard: global.multiTopic?.taskTreeCard === true, // default OFF
    },
    taskRouting: {
      ...global.taskRouting,
      enabled: global.taskRouting?.enabled === true, // default OFF
      botOptions: taskRoutingMatcherBotOptions(botSnapshot),
    },
    remoteAccess,
    oauthRedirectBase: global.oauthRedirectBase ?? null,
    effectiveOAuthRedirectBase: oauthRedirect.effective,
    oauthRedirectBaseSource: oauthRedirect.source,
    httpProxy: global.httpProxy ?? null,
    scheduleTimeZone: global.scheduleTimeZone ?? null,
    hostTimeZone: hostLocalTimeZone(),
    effectiveScheduleTimeZone: scheduleTimeZone(),
  };
}

// Single shared deps object for `applySettingsWrite` — both the browser
// `PUT /api/settings` route and (PR2 C6) the HMAC-gated `PUT /__daemon/settings-write`
// route call through this so error codes / merge semantics stay identical.
const dashboardConfigCoordinator = dashboardCoordinationRuntime?.mode === 'primary'
  ? createDurableConfigCoordinator({
      store: dashboardCoordinationRuntime.store,
      ownerId: `config-dashboard:${process.pid}:${randomBytes(12).toString('hex')}`,
    })
  : undefined;
setDurableConfigCoordinator(dashboardConfigCoordinator);
const hostedEnrollment = new HostedEnrollmentService({
  botsJsonPath: BOTS_JSON_PATH,
  readBinding: readPlatformBindingByUrl,
  log: (message, extra) => logger.warn(message, extra),
  isRunning: appId => Boolean(registry.getByAppId(appId)),
  stopBot: spawnStopBotLive,
  startBot: spawnStartBotLive,
});
// BotOnboardingManager 的 constructor 会立刻恢复中断的 activation marker，
// 其中可能写 bots.json。必须先注册 durable coordinator，再创建 manager；否则
// primary 启动时恢复流程会绕过或缺失跨副本 CAS。
const botOnboarding = new BotOnboardingManager({
  botsJsonPath: BOTS_JSON_PATH,
  stopBotLive: spawnStopBotLive,
  startBotLive: spawnStartBotLive,
  applyHostedEnrollment: (request, local) => hostedEnrollment.apply(request, local),
  createHostedHandoff: appId => {
    const binding = readPlatformBinding();
    if (!binding) {
      throw new HostedEnrollmentError(
        'platform_not_bound',
        '该飞书应用已启用无密钥（TSP）认证。请先执行 botmux bind <平台地址> 绑定中心化平台，再点击重试。',
        403,
      );
    }
    return requestHostedMachineClaim(binding, appId);
  },
  runBotsMutation: mutation => runDurableConfigMutation({
    scope: 'bots',
    path: BOTS_JSON_PATH,
    mutation: async _boundPath => mutation(),
  }),
});

async function reloadLocaleOnAllDaemons(): Promise<void> {
  await Promise.all(registry.list().map(d =>
    fetchDaemonIpc(d.ipcPort, '/api/locale/reload', { method: 'POST' }).catch(() => undefined),
  ));
}
async function disableCrossPrincipalInterruptionOnAllDaemons(): Promise<void> {
  await fanoutCrossPrincipalInterruptionDisable(
    registry.list(),
    fetchDaemonIpc,
    message => logger.warn(message),
  );
}
// Workbench identities cannot fetch /api/settings. Project only this enum onto
// the board and its authenticated event streams, never the settings document.
const currentTitleMode = () => readGlobalConfig().dashboard?.sessionTitleMode ?? DEFAULT_SESSION_TITLE_MODE;
const titleModeListeners = new Set<() => void>();
const personalSubstitutePlatformApiDeps = {
  readPersonal: () => readGlobalConfig().personalSubstitute,
  loadBot: (appId: string) => loadBotConfigs().find(bot => bot.larkAppId === appId),
  readBinding: (platformUrl?: string) => platformUrl === undefined
    ? readPlatformBinding()
    : readPlatformBindingByUrl(platformUrl),
  probe: probeLarkCapabilities,
};
const personalSubstitutePrivateBotP2pApiDeps = {
  loadBot: (appId: string) => loadBotConfigs().find(bot => bot.larkAppId === appId),
  readPersonal: () => readGlobalConfig().personalSubstitute,
};
const offlineNativeOwnerSendProbeCoordinator = new NativeOwnerSendProbeCoordinator({
  readGlobalConfig: () => readGlobalConfig(),
});
const settingsWriteApplierDeps = defaultSettingsWriteApplierDeps(
  resolveDashboardSettings,
  reloadLocaleOnAllDaemons,
  disableCrossPrincipalInterruptionOnAllDaemons,
);
settingsWriteApplierDeps.isAutoUpdateSupportedInstall = dashboardAutoUpdateSupported;
settingsWriteApplierDeps.validateCodexNotifierTargetBotAppId = validateCodexNotifierTargetBotAppId;
settingsWriteApplierDeps.validateHostOverloadAlertTargetBotAppId = validateHostOverloadAlertTargetBotAppId;
settingsWriteApplierDeps.validatePersonalSubstituteTarget = validatePersonalSubstituteTarget;
settingsWriteApplierDeps.validatePersonalSubstitutePlatform = config =>
  validatePersonalSubstitutePlatformConfig(config, personalSubstitutePlatformApiDeps);
settingsWriteApplierDeps.runConfigMutation = mutation => runDurableConfigMutation({
  scope: 'global',
  path: globalConfigPath(),
  mutation: async _boundPath => {
    invalidateGlobalConfigCache();
    return mutation();
  },
}).finally(() => {
  // Read back committed state even when a later part of a mixed write failed.
  for (const refresh of titleModeListeners) refresh();
});

/** Helper to render a {status, body} HandlerResult through `res`. */
function writeHandlerResult(res: import('node:http').ServerResponse, result: GroupsHandlerResult): void {
  const headers = { 'content-type': 'application/json', ...(result.headers ?? {}) };
  res.writeHead(result.status, headers);
  res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
}

// Shared deps for groups-action-helpers — both the browser
// `/api/groups/*` routes and (PR2 C6) the HMAC-gated `/__daemon/groups/*`
// routes use these helpers so response shapes / cascade-close semantics
// stay identical.
const groupsActionDeps: GroupsActionDeps = {
  registryList: () => registry.list(),
  registryGetByAppId: (id) => registry.getByAppId(id),
  proxyToDaemon,
  closeSessionsMatching,
  fetch: fetchDaemonUrl,
  invalidateGroups: () => groupsMatrixSnapshot.invalidate(),
};
const projectGroupModeApiDeps = {
  dataDir: config.session.dataDir,
  groups: () => groupsMatrixSnapshot.get(),
  ensureOnboardingCard: async (
    chatId: string,
    coordinatorAppId: string,
    input: { coordinatorName: string; workerNames: string[] },
  ): Promise<void> => {
    const response = await proxyToDaemon(
      coordinatorAppId,
      `/api/project-groups/${encodeURIComponent(chatId)}/ensure-onboarding-card`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    const body = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
    if (!response.ok || !body.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  },
  clearOnboardingCard: async (chatId: string, coordinatorAppId: string): Promise<void> => {
    const response = await proxyToDaemon(
      coordinatorAppId,
      `/api/project-groups/${encodeURIComponent(chatId)}/clear-onboarding-card`,
      { method: 'POST' },
    );
    const body = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
    if (!response.ok || !body.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  },
  refreshProjectCard: async (chatId: string, coordinatorAppId: string): Promise<ProjectGroupState> => {
    const response = await proxyToDaemon(
      coordinatorAppId,
      `/api/project-groups/${encodeURIComponent(chatId)}/refresh-card`,
      { method: 'POST' },
    );
    const body = await response.json().catch(() => ({})) as {
      ok?: boolean;
      error?: string;
      project?: ProjectGroupState;
    };
    if (!response.ok || !body.ok || !body.project) {
      throw new Error(body.error ?? `HTTP ${response.status}`);
    }
    return body.project;
  },
};

// ─── PR2 C8: Route B internal API (`/__daemon/*`) ───────────────────────────
// HMAC + loopback + ts ±60s + nonce TTL, signed-request envelope = full
// (ts, nonce, method, pathWithQuery, sha256(body)). Reuses `.dashboard-secret`
// for the HMAC key — the same secret the `/__cli/*` protocol uses — but the
// signing material is wider so a CLI signature cannot be replayed here and
// vice versa (different protocols, same secret, no cross-replay).
//
// SECRET fail-closed: `loadOrCreateSecret()` returns a 32-byte base64url
// string and never empty; we still guard below at server-startup time.
if (!SECRET || SECRET.length === 0) {
  logger.error('[dashboard] SECRET is empty — refusing to mount /__daemon/* dispatcher');
  process.exit(1);
}

const daemonInternalApi = createDaemonInternalApi({
  secret: SECRET,
  getSessions: () => aggregator.getSessions(),
  getSchedules: () => aggregator.getSchedules(),
  resolveDashboardSettings,
  buildGroupsMatrix: async () => {
    const { chats, bots } = await groupsMatrixSnapshot.get();
    return { chats, bots };
  },
  settingsApplierDeps: settingsWriteApplierDeps,
  groupsActionDeps,
  proxyToDaemon,
  ownerOf: (sid) => aggregator.ownerOf(sid),
  scheduleOwnerOf: (id) => aggregator.scheduleOwnerOf(id),
  scheduleExists: (id) => aggregator.scheduleExists(id),
  sessionExists: (sessionId) => aggregator.sessionExists(sessionId),
});

class DashboardJsonBodyTooLargeError extends Error {}

async function readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown> {
  const declared = req.headers['content-length'];
  if (maxBytes !== undefined && typeof declared === 'string' && /^\d+$/.test(declared)
    && Number(declared) > maxBytes) {
    req.resume();
    throw new DashboardJsonBodyTooLargeError('request body too large');
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    totalBytes += chunk.byteLength;
    if (maxBytes !== undefined && totalBytes > maxBytes) {
      req.resume();
      throw new DashboardJsonBodyTooLargeError('request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const daemonProxyDeps: DaemonProxyDeps = {
  proxyToDaemon,
  readJsonBody,
  isBodyTooLarge: err => err instanceof DashboardJsonBodyTooLargeError,
};

/** Fast in-process guard against double-clicks within this dashboard process.
 *  Cross-process serialization against the maintenance auto-update (a different
 *  process) is handled separately by the shared file lock in the run route. */
let updateInFlight = false;
const updateOperations = new DashboardUpdateOperations({ isBusy: () => updateInFlight });
// The dashboard process survives while pnpm swaps its versioned realpath. Keep
// the successful plan (including its stable package root) so follow-up status,
// update, and restart requests do not reuse the removed old runtime realpath.
let lastSuccessfulUpdatePlan: GlobalInstallPlan | undefined;
// Install layout success is stable for this process (a successful in-place
// update is separately covered by lastSuccessfulUpdatePlan). A negative probe
// may be a transient pnpm failure, so it expires and retries instead of hiding
// auto-update until the next Dashboard restart.
const processAutoUpdateSupported = createAutoUpdateSupportResolver({
  probe: isAutoUpdateSupportedInstall,
});
function dashboardAutoUpdateSupported(): boolean {
  return lastSuccessfulUpdatePlan !== undefined || processAutoUpdateSupported();
}
let pendingBinaryRestart: { target: string; version: string } | undefined;
let sourceReleaseBackup: string | null | undefined;
const sourceReleaseInstall = new SourceReleaseInstall();

function restoreSourceReleaseInstall(): void {
  if (!isLocalDevInstall()) {
    sourceReleaseInstall.complete(process.execPath, isStandaloneBinary(), resolveCurrentVersion());
    return;
  }
  const installed = sourceReleaseInstall.recover(botmuxInstallRoot(), (target, version) => verifyBinaryRestartTarget({ target, version }));
  if (installed) {
    pendingBinaryRestart = { target: installed.target, version: installed.version };
    sourceReleaseBackup = installed.backupLauncher;
    pendingLocalDevRestart = undefined;
  } else {
    // A deliberate source restoration must also retire this process's cached
    // binary handoff, rather than keep blocking updates/restart on an old plan.
    pendingBinaryRestart = undefined;
    sourceReleaseBackup = undefined;
  }
}
// Live progress of a standalone-binary download running in THIS dashboard
// process (the asset download makes the update task long-lived). Surfaced via
// /api/update/status for the UI poller; undefined outside a binary swap.
let binaryUpdateProgress: {
  version: string;
  phase: BinaryUpdatePhase;
  bytesReceived: number;
  bytesTotal: number | null;
} | undefined;

// Local-dev counterpart: the checkout a successful /api/update/run built, and
// its post-build HEAD. Pinned so the follow-up /api/update/restart applies THIS
// build's target — not a wrapper that a concurrent `bun run use:here` in another
// worktree may have re-pointed between the two requests (run builds B, wrapper
// flips to C, restart would otherwise restart C or fall back to A). Cleared
// once consumed by a restart. A plain "restart" (no preceding run) still
// resolves the wrapper live.
let pendingLocalDevRestart: { dir: string; head: string } | undefined;

// Cache the upstream version/changelog lookups so the nav-badge check + the
// Settings card don't hammer the npm registry / GitHub on every page load.
// GitHub's unauthenticated API is only 60 req/h per IP, so caching the changelog
// also keeps us from exhausting it. Failures cache briefly so they self-heal.
const LATEST_TTL_MS = 30 * 60_000;
const CHANGELOG_TTL_MS = 15 * 60_000;
const FAILURE_TTL_MS = 60_000;
type LatestVersionCache = {
  value: string | null;
  source: UpdateVersionSource | null;
  at: number;
  ttlMs: number;
  lookupOk: boolean;
  releaseBacked: boolean;
  fallbackStreak: number;
};
let latestVersionCache: LatestVersionCache | null = null;
let latestVersionLookupInFlight: {
  releaseBacked: boolean;
  value: Promise<LatestVersionCache>;
} | null = null;
let changelogCache: { key: string; value: ChangelogResult; at: number } | null = null;
let rollbackVersionCache: { current: string; value: RollbackVersionsResult; at: number } | null = null;
let rollbackVersionLookupInFlight: { current: string; value: Promise<RollbackVersionsResult> } | null = null;

async function cachedLatestVersion(force = false): Promise<LatestVersionCache> {
  const now = Date.now();
  const strategy = currentUpdateStrategy(botmuxInstallRoot());
  const releaseBacked = isLocalDevInstall() || strategy.kind === 'self-replace' || strategy.kind === 'install-release';
  if (!force
    && latestVersionCache?.releaseBacked === releaseBacked
    && now - latestVersionCache.at < latestVersionCache.ttlMs) {
    return latestVersionCache;
  }
  // When forcing a refresh, don't piggy-back on an in-flight lookup that may
  // have started before the user asked for a refresh — start a fresh one so
  // the result reflects the current upstream state, not a stale query.
  if (!force && latestVersionLookupInFlight?.releaseBacked === releaseBacked) {
    return latestVersionLookupInFlight.value;
  }

  const lookup = (async () => {
    const result: { version: string | null; source: UpdateVersionSource | null } = releaseBacked
      ? await fetchReleaseLatestVersion()
      : {
          version: await fetchLatestVersion(),
          source: 'configured',
        };
    if (!result.version) result.source = null;
    const fallbackStreak = result.source === 'configured-fallback'
      ? latestVersionCache?.releaseBacked === releaseBacked
        && latestVersionCache.source === 'configured-fallback'
        ? latestVersionCache.fallbackStreak + (force ? 0 : 1)
        : 1
      : 0;
    const ttlMs = !result.version
      ? FAILURE_TTL_MS
      : result.source === 'configured-fallback'
        ? mirrorFallbackRetryMs(fallbackStreak)
        : LATEST_TTL_MS;
    latestVersionCache = {
      value: result.version ?? latestVersionCache?.value ?? null,
      source: result.source ?? latestVersionCache?.source ?? null,
      at: Date.now(),
      ttlMs,
      lookupOk: result.version !== null,
      releaseBacked,
      fallbackStreak,
    };
    return latestVersionCache;
  })();
  const inFlight = { releaseBacked, value: lookup };
  latestVersionLookupInFlight = inFlight;
  try {
    return await lookup;
  } finally {
    if (latestVersionLookupInFlight === inFlight) latestVersionLookupInFlight = null;
  }
}

async function cachedChangelog(current: string, now = Date.now()): Promise<ChangelogResult> {
  const ttl = changelogCache?.value.ok ? CHANGELOG_TTL_MS : FAILURE_TTL_MS;
  if (changelogCache && changelogCache.key === current && now - changelogCache.at < ttl) return changelogCache.value;
  const value = await fetchReleasesSince(current);
  changelogCache = { key: current, value, at: now };
  return value;
}

async function cachedRollbackVersions(current: string, force = false): Promise<RollbackVersionsResult> {
  const now = Date.now();
  const ttl = rollbackVersionCache?.value.ok ? LATEST_TTL_MS : FAILURE_TTL_MS;
  if (!force && rollbackVersionCache?.current === current && now - rollbackVersionCache.at < ttl) {
    return rollbackVersionCache.value;
  }
  if (rollbackVersionLookupInFlight?.current === current) return rollbackVersionLookupInFlight.value;

  const lookup = (async () => {
    const result = await fetchRollbackVersions(current);
    const previous = rollbackVersionCache?.current === current ? rollbackVersionCache.value.versions : [];
    const value = result.ok ? result : { ok: false, versions: previous };
    rollbackVersionCache = { current, value, at: Date.now() };
    return value;
  })();
  rollbackVersionLookupInFlight = { current, value: lookup };
  try {
    return await lookup;
  } finally {
    if (rollbackVersionLookupInFlight?.value === lookup) rollbackVersionLookupInFlight = null;
  }
}

function currentInstalledVersion(): string {
  restoreSourceReleaseInstall();
  if (pendingBinaryRestart) return pendingBinaryRestart.version;
  if (!lastSuccessfulUpdatePlan) return resolveCurrentVersion();
  const version = botmuxVersionAt(lastSuccessfulUpdatePlan.activePackageRoot);
  return version === '0.0.0' ? resolveCurrentVersion() : version;
}

/**
 * Local-dev update: git-clean check (fail closed) → git pull --ff-only →
 * bun run build, all in the checkout the global wrapper points at. Mirrors the CLI
 * `cmdUpgradeLocalDev` via the shared local-dev-update helpers. Returns the
 * checkout dir, its version before/after, and whether HEAD advanced; the caller
 * applies the restart through the existing lease/intent path. A successful
 * build always requires a restart to take effect (dist/ is regenerated), which
 * the caller signals independently of `changed`. Rejects with a stable `code`
 * on the recoverable, UI-actionable failures.
 */
const localDevForceUpdates = new LocalDevForceUpdates();

async function runLocalDevUpdate(forceToken?: string): Promise<{ dir: string; changed: boolean; oldVersion: string; newVersion: string; head: string; backupRef?: string }> {
  const dir = resolveLocalDevCheckoutDir();
  if (!isGitWorktree(dir)) {
    throw Object.assign(new Error(`${dir} is not a git worktree`), { code: 'not_a_worktree', dir });
  }
  let status: string;
  try {
    status = gitPorcelainStatus(dir);
  } catch (e) {
    throw Object.assign(new Error(e instanceof Error ? e.message : String(e)), { code: 'git_status_failed', dir });
  }
  if (status && !forceToken) {
    throw Object.assign(new Error('working tree has uncommitted changes'), {
      code: 'dirty_worktree', dir, status,
    });
  }
  const before = gitHeadSha(dir);
  const oldVersion = resolveCurrentVersionAt(dir);
  let backupRef: string | undefined;
  try {
    if (forceToken) {
      ({ backupRef } = await localDevForceUpdates.apply(dir, forceToken));
      await runLocalDevStep(dir, 'bun', ['install', '--frozen-lockfile']);
      await runLocalDevStep(dir, 'bun', ['run', 'build']);
    } else {
      for (const { command, args } of localDevUpdateSteps()) await runLocalDevStep(dir, command, args);
    }
  } catch (e) {
    if (backupRef && e instanceof Error) Object.assign(e, { backupRef });
    throw e;
  }
  const after = gitHeadSha(dir);
  // The update rewrites HEAD/refs in this same process; drop the cached
  // describe result for this checkout before reading the post-update version.
  invalidateResolveCurrentVersionCache(dir);
  const newVersion = resolveCurrentVersionAt(dir);
  return { dir, changed: before === '' || after === '' ? true : before !== after, oldVersion, newVersion, head: after, backupRef };
}

/**
 * Attach to one daemon: hydrate its sessions/schedules into the aggregator,
 * THEN open the SSE subscription.
 *
 * The subscription runs a snapshot barrier (subscribeDaemon's `onConnected`):
 * after every stream establishment and BEFORE any frame is read. When step 1
 * already hydrated sessions, the first barrier skips only their duplicate fetch;
 * schedules are still refreshed because they have no SSE replay. All retries and
 * reconnects install a fresh full snapshot. Incoming frames stay queued in the
 * stream and then apply on top in order. This gives two guarantees at once:
 *
 * 1. No reverse clobber: the barrier snapshot is installed before any frame
 *    is applied, so a slow snapshot response can never overwrite state that
 *    a faster SSE event already delivered (a naive post-subscribe hydrate
 *    would).
 * 2. No forward gap: events fired between step 1 below and the stream
 *    handshake are picked up by the barrier snapshot, and events missed
 *    during a drop are recovered by the barrier re-run on reconnect.
 *
 * The blocking hydrate in step 1 still matters: it populates the cache
 * before the dashboard starts serving, and keeps a daemon's last-known
 * state visible even if its SSE stream never connects.
 *
 * Idempotent: a second call for the same daemon while one is in flight is a
 * no-op; the subscription itself is installed once.
 */
async function attachDaemon(d: import('./dashboard/registry.js').DaemonInfo): Promise<void> {
  if (attaching.has(d.larkAppId)) return;
  attaching.add(d.larkAppId);
  try {
    // 1. Blocking snapshot (see above)
    try {
      const [sRes, schRes] = await Promise.all([
        fetchDaemonIpc(d.ipcPort, '/api/sessions'),
        fetchDaemonIpc(d.ipcPort, '/api/schedules'),
      ]);
      const s = await sRes.json() as { sessions: any[] };
      const sch = await schRes.json() as { schedules: any[] };
      const rows = (s.sessions ?? []).map((row) => (
        d.botAvatarUrl ? { ...row, botAvatarUrl: d.botAvatarUrl } : row
      ));
      aggregator.hydrateSessions(d.larkAppId, rows);
      for (const row of rows) sessionPresentation.schedule(d.larkAppId, row);
      aggregator.hydrateSchedules(d.larkAppId, sch.schedules ?? []);
    } catch (e: any) {
      logger.warn(`[dashboard] hydrate ${d.larkAppId}: ${e.message ?? e}`);
    }
    // 2. Open SSE subscription if not already (idempotent). The barrier
    //    below runs inside subscribeDaemon, after the stream is established.
    if (!subs.has(d.larkAppId)) {
      subs.set(d.larkAppId, {
        ipcPort: d.ipcPort,
        off: subscribeDaemon(d, aggregator, e =>
          logger.warn(`[aggregator] ${d.larkAppId}: ${e.message}`),
          (_url, init) => fetchDaemonIpc(d.ipcPort, '/api/events', init),
          // Snapshot barrier: install an authoritative snapshot before any
          // frame is read. Frames arriving during this fetch stay queued in
          // the stream and apply afterwards, so the snapshot can never
          // clobber fresher SSE state; on reconnect it recovers missed
          // events. The subscription signal is the generation arbitration:
          // if aborted mid-flight (daemon offline, newer generation), the
          // snapshot is discarded instead of clobbering the new generation.
          (signal, context) => reconcileDaemon(d, signal, context),
        ),
      });
    }
  } finally {
    attaching.delete(d.larkAppId);
  }
}

/**
 * Reconcile one daemon's snapshot into the aggregator (subscribeDaemon
 * barrier). The full path refreshes sessions and schedules and schedules
 * presentation enrichment; the initial sessions-hydrated path refreshes only
 * schedules, while session presentation was already scheduled in step 1.
 */
async function reconcileDaemon(
  d: import('./dashboard/registry.js').DaemonInfo,
  signal: AbortSignal,
  context: DaemonConnectedContext,
): Promise<void> {
  if (context.skipSessionFetch) {
    // Sessions already have a pre-subscribe snapshot plus SSE replay. Schedules
    // have no replay and must retain their post-connect authoritative barrier.
    await reconcileDaemonSchedules(d, aggregator, signal);
    return;
  }
  const snapshot = await reconcileDaemonSnapshot(d, aggregator, signal);
  if (!snapshot) return;
  for (const row of snapshot.sessions) {
    sessionPresentation.schedule(d.larkAppId, row);
  }
}

function syncSubscriptions(): void {
  const daemons = registry.list();
  const online = new Set(daemons.map(d => d.larkAppId));
  // Attach (hydrate + subscribe) any newly-online daemon. Fire-and-forget
  // because the registry callback is sync and the attach is per-daemon
  // independent.
  for (const d of daemons) {
    // A daemon that came back on another IPC port (its descriptor rewritten in
    // place, never removed) is not "already attached": the old subscription
    // and its snapshot closure would keep dialling the dead port forever.
    const sub = subs.get(d.larkAppId);
    if (sub && sub.ipcPort !== d.ipcPort) {
      sub.off();
      subs.delete(d.larkAppId);
    }
    if (!subs.has(d.larkAppId)) {
      void attachDaemon(d);
    }
    // Push avatar changes in BOTH directions: gating on `d.botAvatarUrl` would
    // leave the stale image on every row when a bot's avatar is cleared.
    const avatar = d.botAvatarUrl ?? null;
    for (const row of aggregator.getSessions()) {
      if (row.larkAppId !== d.larkAppId || (row.botAvatarUrl ?? null) === avatar) continue;
      aggregator.applyEvent(d.larkAppId, {
        type: 'session.update',
        body: { sessionId: row.sessionId, patch: { botAvatarUrl: avatar } },
      });
    }
  }
  // Close subscriptions for daemons that went offline. Cache entries are
  // intentionally retained — the user may still want to see the last-known
  // state of those sessions/schedules in the dashboard.
  for (const [id, sub] of subs) {
    if (!online.has(id)) { sub.off(); subs.delete(id); }
  }
}

await registry.start();
registry.on(syncSubscriptions);
// Initial attach for every daemon already known. Run in parallel so a slow
// daemon doesn't block the others.
await Promise.all(registry.list().map(attachDaemon));

const codexNotifierAbort = new AbortController();
if (resolveCodexNotifierConfig().enabled) {
  try {
    installCodexNotifierHook();
  } catch (error) {
    logger.warn(`[codex-notifier] Hook reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
void runCodexNotifierWorkerSupervisor({
  dataDir: config.session.dataDir,
  signal: codexNotifierAbort.signal,
  emit: item => emitCodexNotifierOutboxItem(item, { signal: codexNotifierAbort.signal }),
  runProducer: signal => runCodexSideConversationMonitor({
    dataDir: config.session.dataDir,
    signal,
    logger,
  }),
  logger,
  onLeaseUnavailable: path => {
    logger.warn(`[codex-notifier] outbox worker 已由另一 Dashboard 持有，等待接管：${path}`);
  },
});

// bots.json for the monitor's daemon seeds, re-parsed only when the file changes.
// loadBotConfigs() parses and validates the whole registry on every call — a
// couple of MB on a large fleet — and the sampler asked for it every 10s, on the
// event loop. Keyed on mtime+size so a hot edit still shows up on the next tick;
// a read failure keeps the last good snapshot rather than throwing out of the
// sampler's timer (which would be an uncaught exception in this process).
let monitorBotConfigsMemo: { key: string; configs: BotConfig[] } | null = null;
function monitorBotConfigsKey(): string | null {
  try {
    // getLoadedConfigPath() honours BOTS_CONFIG once the registry has been
    // loaded at least once (it has, long before the sampler's first tick).
    const st = statSync(getLoadedConfigPath() ?? BOTS_JSON_PATH);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}
function monitorBotConfigs(): BotConfig[] {
  const key = monitorBotConfigsKey();
  if (key !== null && monitorBotConfigsMemo?.key === key) return monitorBotConfigsMemo.configs;
  try {
    const configs = loadBotConfigs();
    const loadedKey = monitorBotConfigsKey();
    monitorBotConfigsMemo = loadedKey === null ? null : { key: loadedKey, configs };
    return configs;
  } catch {
    return monitorBotConfigsMemo?.configs ?? [];
  }
}

// The singleton itself is constructed near the coordination startup above so
// early heartbeat sampling cannot hit its TDZ; start the sampler only now that
// the config-memo helpers and the rest of module initialization are in place.
resourceMonitor.start();

// ─── Static frontend ─────────────────────────────────────────────────────────

// Path to the bundled frontend (sibling of dist/dashboard.js)
const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, 'dashboard-web');
const DEV_RELOAD_MARKER = join(WEB_DIR, '.botmux-dashboard-dev');
const DEV_RELOAD_VERSION = join(WEB_DIR, '.botmux-dashboard-reload');

/**
 * Request-relative asset path → on-disk path to read, or null when we have no
 * such asset. The ONE place that knows whether the frontend lives on disk
 * (source/npm) or inside the compiled binary's virtual filesystem.
 *
 * WHY: `WEB_DIR` is derived from `__dirname`, which in the compiled single binary
 * is the virtual `/$bunfs/root` — a path that does not exist on disk (the
 * documented CLAUDE.md `__dirname` hazard). Every asset request therefore missed
 * and fell through to the catch-all 404: the login redirect landed on `/` and
 * returned `{"error":"not_found_yet","path":"/"}`, so the Dashboard was entirely
 * unreachable from a compiled binary while working fine from npm/source.
 *
 * In compiled mode the assets are embedded instead (see
 * scripts/generate-dashboard-embed.mjs) and Bun renames each one with a content
 * hash, so the request path cannot address them directly — the generated manifest
 * supplies the mapping. Extensions are preserved, so MIME lookup is unaffected.
 *
 * Path traversal is handled differently per mode, and both are closed:
 *  • Embedded: the manifest is a build-time allowlist, so a traversal string
 *    simply misses. The lookup still goes through `hasOwnProperty` and a string
 *    check — a plain `map[rel]` answers `__proto__`/`constructor`/`toString` with
 *    inherited objects and functions (MEASURED), and handing one of those onward
 *    would only be stopped by a downstream throw. A security property should not
 *    rest on that.
 *  • On disk: the resolved path must stay inside WEB_DIR.
 *
 * Returns null (→ caller 404s) rather than throwing: an asset genuinely absent
 * from the bundle must stay a 404, exactly as a missing file on disk does.
 */
function resolveWebAsset(rel: string): string | null {
  const embedded = embeddedDashboardAssets();
  if (embedded) {
    if (!Object.prototype.hasOwnProperty.call(embedded, rel)) return null;
    const fp = embedded[rel];
    return typeof fp === 'string' && fp.length > 0 ? fp : null;
  }
  // Source / npm install: real directory on disk. Keep the path-traversal guard
  // here — `rel` is derived from the request.
  const fp = resolve(WEB_DIR, rel);
  const relToRoot = relative(resolve(WEB_DIR), fp);
  if (relToRoot === '..' || relToRoot.startsWith('..\\') || relToRoot.startsWith('../') || isAbsolute(relToRoot)) return null;
  return fp;
}

/**
 * The compiled binary's embedded-asset manifest, or null when running from
 * source/npm (where the frontend is a real directory on disk). Resolved once and
 * cached — including the null.
 *
 * HOW IT GETS HERE: the compiled build's plugin (scripts/bun-native-embed-plugin.mjs)
 * prepends a generated block of `import … with { type: 'file' }` statements to
 * this module and assigns the map to `globalThis.__BOTMUX_DASHBOARD_ASSETS__`.
 *
 * It has to arrive by build-time injection rather than an ordinary import:
 *  • A static `import './dashboard-web-embedded.js'` would make `tsc` (and a
 *    plain source checkout) demand a generated artifact that only exists after
 *    `bun run dashboard:bundle`.
 *  • A runtime `require()` of it does NOT work: Bun only embeds what it can trace
 *    statically, and MEASURED, a `createRequire` require of the manifest bundled
 *    1 module and embedded zero assets — the binary would still 404 everything.
 */
let embeddedAssetsCache: Record<string, string> | null | undefined;
function embeddedDashboardAssets(): Record<string, string> | null {
  if (embeddedAssetsCache !== undefined) return embeddedAssetsCache;
  const injected = (globalThis as Record<string, unknown>).__BOTMUX_DASHBOARD_ASSETS__;
  if (injected && typeof injected === 'object') {
    embeddedAssetsCache = injected as Record<string, string>;
  } else {
    embeddedAssetsCache = null;
    // A compiled binary with no injected manifest is a BUILD regression, not a
    // runtime condition to paper over. Say it loudly: the symptom is a 404 on
    // every page, which otherwise reads as a routing or auth bug.
    if (isStandaloneBinary()) {
      logger.error('[dashboard] compiled binary has no embedded frontend — every asset will 404');
    }
  }
  return embeddedAssetsCache;
}

/** Cache-busting stamp for embedded assets, whose `mtimeMs` is 0 (MEASURED).
 *  The baked release version changes with every binary, so it invalidates a
 *  browser's cached copy exactly when the binary changes. */
function embeddedAssetStamp(): string {
  return (bakedBinaryVersion() ?? 'embedded').replace(/[^\w.-]/g, '');
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.wasm': 'application/wasm',
};

/** Stream an absolute file that lives outside WEB_DIR (e.g. plugin dashboard
 *  assets). Callers must pass only vetted paths. */
function serveFileAbs(res: ServerResponse, fp: string): boolean {
  let st;
  try { st = statSync(fp); } catch { return false; }
  if (!st.isFile()) return false;
  res.writeHead(200, {
    'content-type': MIME[extname(fp)] ?? 'application/octet-stream',
    'content-length': String(st.size),
  });
  createReadStream(fp).pipe(res);
  return true;
}

function dashboardDevReloadEnabled(): boolean {
  return process.env.BOTMUX_DASHBOARD_DEV_RELOAD === '1' || existsSync(DEV_RELOAD_MARKER);
}

function dashboardDevReloadVersion(): string | null {
  try {
    const st = statSync(DEV_RELOAD_VERSION);
    if (!st.isFile()) return null;
    return `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

function devReloadSnippet(): string {
  return `
<script type="module">
(() => {
  if (!('__BOTMUX_DASHBOARD_DEV_RELOAD__' in window)) {
    Object.defineProperty(window, '__BOTMUX_DASHBOARD_DEV_RELOAD__', { value: true });
    const source = new EventSource('/__dev/reload');
    source.addEventListener('reload', () => location.reload());
  }
})();
</script>`;
}

function injectDevReload(html: string): string {
  const snippet = devReloadSnippet();
  return html.includes('</body>') ? html.replace('</body>', `${snippet}\n</body>`) : `${html}\n${snippet}`;
}

function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  options: { injectHtml?: (html: string) => string } = {},
): boolean {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const fp = resolveWebAsset(rel);
  if (!fp) return false;
  // Asset-identity decisions below key off the REQUEST path, not `fp`: in the
  // compiled binary `fp` is a content-hash-renamed file in the virtual fs
  // (`chunks/x.js` → `/$bunfs/root/x-<hash>.js`), so `relative(WEB_DIR, fp)`
  // would classify every embedded asset wrongly — no chunk would be immutable
  // and index.html would never get its CSRF shell injected.
  const relToRoot = rel;
  try {
    const st = statSync(fp);
    if (!st.isFile()) return false;
    // Fixed entry filenames (index.html/app.js/style.css) need revalidation so
    // a deploy never serves new JS with old CSS. Lazy chunks are content-hashed
    // and can be cached immutably once the current app.js points at them.
    const immutableChunk = relToRoot.startsWith('chunks/') || relToRoot.startsWith('chunks\\');
    // `mtimeMs` is 0 for an embedded file (MEASURED), so the ETag would collapse
    // to size alone across a whole compiled release. Fold in the baked build
    // identity so a new binary always invalidates the browser's cache.
    const etagStamp = st.mtimeMs > 0 ? Math.floor(st.mtimeMs).toString(16) : embeddedAssetStamp();
    const etag = `W/"${st.size.toString(16)}-${etagStamp}"`;
    const isIndex = relToRoot === 'index.html';
    const devIndex = isIndex && dashboardDevReloadEnabled();
    // 注入 CSRF 票据的壳是每次请求现生成的：ETag 只反映磁盘文件，走 304 会让浏览
    // 器复用上一次（可能已随认证结束作废）的票据，所以这条路径不缓存、不 304。
    const dynamicIndex = devIndex || (isIndex && !!options.injectHtml);
    const contentType = MIME[extname(fp)] ?? 'application/octet-stream';
    const cacheControl = dynamicIndex
      ? 'no-store'
      : immutableChunk ? 'public, max-age=31536000, immutable' : 'no-cache';
    sendStaticAsset({
      req,
      res,
      relPath: relToRoot,
      baseEtag: etag,
      contentType,
      cacheControl,
      size: st.size,
      dynamic: dynamicIndex,
      loadRaw: () => {
        if (!dynamicIndex) return readFileSync(fp);
        let html = readFileSync(fp, 'utf8');
        if (options.injectHtml) html = options.injectHtml(html);
        if (devIndex) html = injectDevReload(html);
        return Buffer.from(html, 'utf8');
      },
    });
    return true;
  } catch {
    return false;
  }
}

function dashboardEntriesForRecord(record: InstalledPluginRecord): PluginDashboardEntry[] {
  return record.contributions?.dashboard ?? [];
}

function listDashboardPluginEntries(): Array<{ pluginId: string; id: string; route: string; entry: string; url: string; displayName?: string; pinned: boolean }> {
  const pinned = new Set(normalizePluginIdList(readGlobalConfig().dashboard?.pinnedPlugins) ?? []);
  const out: Array<{ pluginId: string; id: string; route: string; entry: string; url: string; displayName?: string; pinned: boolean }> = [];
  for (const record of Object.values(readPluginRegistry().plugins)) {
    const dashboardEntries = dashboardEntriesForRecord(record);
    for (const entry of dashboardEntries) {
      out.push({
        pluginId: record.id,
        id: entry.id,
        route: entry.route,
        entry: entry.entry,
        url: `/plugins/${encodeURIComponent(record.id)}/${entry.entry}`,
        pinned: pinned.has(record.id),
        ...(record.manifest.displayName ? { displayName: record.manifest.displayName } : {}),
      });
    }
  }
  return out.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id));
}

function servePluginStatic(res: ServerResponse, pathname: string): boolean {
  const match = pathname.match(/^\/plugins\/([^/]+)\/(.+)$/);
  if (!match) return false;
  const pluginId = decodeURIComponent(match[1]);
  const relPath = decodeURIComponent(match[2]);
  const record = readPluginRegistry().plugins[pluginId];
  if (!record) return false;
  const dashboardEntries = dashboardEntriesForRecord(record);
  const allowed = dashboardEntries.some((entry) => {
    const base = entry.entry.replace(/\/[^/]*$/, '/');
    return relPath === entry.entry || relPath.startsWith(base);
  });
  if (!allowed) return false;
  try {
    return serveFileAbs(res, resolvePluginPath(pluginRuntimeDir(pluginId), relPath, 'dashboard_asset'));
  } catch {
    return false;
  }
}

function addPluginId(list: unknown, pluginId: string): string[] {
  const current = normalizePluginIdList(list) ?? [];
  return current.includes(pluginId) ? current : [...current, pluginId];
}

function removePluginId(list: unknown, pluginId: string): string[] {
  return (normalizePluginIdList(list) ?? []).filter(id => id !== pluginId);
}

function pluginEnabledPatch(body: unknown): boolean | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const enabled = (body as { enabled?: unknown }).enabled;
  return typeof enabled === 'boolean' ? enabled : null;
}

function pluginPinnedPatch(body: unknown): boolean | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const pinned = (body as { pinned?: unknown }).pinned;
  return typeof pinned === 'boolean' ? pinned : null;
}

async function writeDashboardPluginPin(pluginId: string, pinned: boolean): Promise<void> {
  await runDurableConfigMutation({
    scope: 'global',
    path: globalConfigPath(),
    mutation: async _boundPath => {
      invalidateGlobalConfigCache();
      const current = normalizePluginIdList(readGlobalConfig().dashboard?.pinnedPlugins) ?? [];
      const next = pinned ? addPluginId(current, pluginId) : removePluginId(current, pluginId);
      mergeDashboardConfig({ pinnedPlugins: next });
    },
  });
}

function requireInstalledPlugin(pluginId: string): InstalledPluginRecord | null {
  if (!isValidPluginId(pluginId)) return null;
  return readPluginRegistry().plugins[pluginId] ?? null;
}

function cleanPluginListForInstalled(list: unknown, installed: Set<string>): string[] {
  return (normalizePluginIdList(list) ?? []).filter(id => installed.has(id));
}

function latestGatewayDiagnostics(): Map<string, unknown[]> {
  const root = join(config.session.dataDir, 'mcp-gateway');
  const byPlugin = new Map<string, unknown[]>();
  if (!existsSync(root)) return byPlugin;
  const files = listLatestDiagnosticFiles(root, 50);
  const seen = new Set<string>();
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(root, file), 'utf-8'));
      for (const server of Array.isArray(parsed?.servers) ? parsed.servers : []) {
        const pluginId = typeof server?.pluginId === 'string' ? server.pluginId : '';
        const serverName = typeof server?.serverName === 'string' ? server.serverName : '';
        if (!pluginId || !serverName) continue;
        const key = `${pluginId}\0${serverName}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const bucket = byPlugin.get(pluginId) ?? [];
        bucket.push({ ...server, sessionId: parsed.sessionId, generatedAt: parsed.generatedAt });
        byPlugin.set(pluginId, bucket);
      }
    } catch { /* one corrupt diagnostic must not hide the plugin page */ }
  }
  return byPlugin;
}

async function listDashboardPluginsPayload(): Promise<Record<string, unknown>> {
  const registryFile = readPluginRegistry();
  const installed = new Set(Object.keys(registryFile.plugins));
  const globalPlugins = cleanPluginListForInstalled(readGlobalConfig().plugins, installed);
  const globalSet = new Set(globalPlugins);
  const pinnedSet = new Set(normalizePluginIdList(readGlobalConfig().dashboard?.pinnedPlugins) ?? []);
  let botConfigs: BotConfig[] = [];
  try { botConfigs = loadBotConfigs(); } catch (error) {
    // Only an absent config is an empty fleet during setup. Truncated,
    // unreadable or invalid content must stay visible as an API failure.
    if (!(error instanceof BotConfigNotFoundError)) throw error;
  }
  const nameOf = dashboardBotNameLookup(botConfigs);
  const bots = botConfigs.map((bot, index) => {
    return {
      id: bot.larkAppId,
      name: nameOf(bot.larkAppId) || `Bot ${index + 1}`,
      plugins: resolveEffectivePluginIds(bot, { plugins: globalPlugins }),
    };
  });
  // Disabled retired rows survive the loader as raw-slot placeholders. Keep
  // them in the Bot list, but never construct their removed adapters.
  const gatewayAdapters = [...new Map(botConfigs.filter(bot => !retiredCli(bot.cliId)).map(bot => {
    const adapter = createCliAdapterSync(bot.cliId, bot.cliPathOverride);
    return [adapter.id, inspectGatewayEntry(adapter)] as const;
  })).values()];
  const gatewayDiagnostics = latestGatewayDiagnostics();
  const serviceReports = await listPluginServiceStatus();
  const serviceByPlugin = new Map<string, typeof serviceReports>();
  for (const report of serviceReports) {
    const bucket = serviceByPlugin.get(report.pluginId) ?? [];
    bucket.push(report);
    serviceByPlugin.set(report.pluginId, bucket);
  }
  const plugins = Object.values(registryFile.plugins)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(record => ({
      id: record.id,
      packageName: record.packageName,
      version: record.version,
      stateHash: pluginRecordHash(record),
      source: record.source,
      installedAt: record.installedAt,
      updatedAt: record.updatedAt,
      displayName: record.manifest.displayName,
      description: record.description,
      audience: record.manifest.audience,
      dependencies: record.manifest.dependencies?.plugins ?? [],
      contributions: record.contributions ?? {},
      skillsCount: record.contributions?.skills?.length ?? (record.manifest as any).skills?.length ?? 0,
      mcpCount: record.contributions?.mcp ? 1 : 0,
      dashboard: dashboardEntriesForRecord(record).map(entry => ({
        ...entry,
        url: `/plugins/${encodeURIComponent(record.id)}/${entry.entry}`,
      })),
      service: record.manifest.service,
      serviceReport: serviceByPlugin.get(record.id)?.[0],
      pinnedToSidebar: pinnedSet.has(record.id) && dashboardEntriesForRecord(record).length > 0,
      enabledGlobal: globalSet.has(record.id),
      enabledByBot: Object.fromEntries(bots.map(bot => [bot.id, bot.plugins.includes(record.id)])),
      gatewayAdapters,
      mcpDiagnostics: gatewayDiagnostics.get(record.id) ?? [],
    }));
  return { plugins, globalPlugins, bots, gatewayAdapters };
}

async function writeGlobalPluginBinding(pluginId: string, enabled: boolean): Promise<void> {
  // The live check runs plugin code for up to 20s. Keep it outside the config
  // lease: the caller's plugin service lock already pins the registry record.
  if (enabled) await assertPluginPrerequisitesReady(pluginId);
  await runDurableConfigMutation({
    scope: 'global',
    path: globalConfigPath(),
    mutation: async _boundPath => {
      invalidateGlobalConfigCache();
      // Compose from the latest on-disk plugins list inside the global lock so
      // two concurrent enable/disable toggles cannot overwrite each other's id
      // (#5997). Validation/materialization stay in the same critical section
      // and still abort the write when the transition is illegal.
      updateGlobalConfigBlock('plugins', (rawPlugins) => {
        // Fail fast on a corrupt/unreadable document BEFORE the materialize
        // side effect: the helper's composition read is forgiving (returns {}),
        // while mergeGlobalConfigUnlocked's strict read would only reject after
        // this updater ran. Mirrors the pre-#5997 readGlobalConfig() failure.
        assertGlobalConfigReadable();
        const current = normalizePluginIdList(rawPlugins) ?? [];
        assertPluginBindingTransition(pluginId, enabled, current);
        if (enabled) materializePlugin(pluginId);
        const next = enabled ? addPluginId(current, pluginId) : removePluginId(current, pluginId);
        return next.length > 0 ? next : null;
      });
    },
  });
}

async function writeBotPluginBinding(pluginId: string, larkAppId: string, enabled: boolean): Promise<boolean> {
  invalidateGlobalConfigCache();
  try { loadBotConfigs(); } catch { return false; }
  const path = requireConfigPath();
  const defaults = normalizePluginIdList(readGlobalConfig().plugins) ?? [];
  if (defaults.includes(pluginId)) throw new Error('请先关闭全局启用，再按 Bot 配置');
  // Never hold bots.json's cross-process lock (5s waiter budget) across the
  // plugin's live check (up to 20s); the service lock still pins the record.
  if (enabled) await assertPluginPrerequisitesReady(pluginId);
  return runDurableConfigMutation({
    scope: 'bots',
    path,
    mutation: boundPath => withFileLock(boundPath, async () => {
      const raw = await readRawConfig(boundPath);
      const index = findEntryIndex(raw, larkAppId);
      if (index < 0) return false;
      const entry = raw[index];
      const current = Object.prototype.hasOwnProperty.call(entry, 'plugins') ? entry.plugins : undefined;
      const effective = resolveEffectivePluginIds(
        { plugins: normalizePluginIdList(current) ?? [] },
        { plugins: defaults },
      );
      assertPluginBindingTransition(pluginId, enabled, effective);
      if (enabled) materializePlugin(pluginId);
      const next = updateBotPluginOverride(current, pluginId, enabled);
      if (next.length > 0) entry.plugins = next;
      else delete entry.plugins;
      await writeRawConfigAtomic(boundPath, raw);
      return true;
    }),
  });
}

function pluginJson(res: ServerResponse, status: number, body: unknown): true {
  jsonRes(res, status, body);
  return true;
}

async function handlePluginManagementApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  legacyAuthed: boolean,
): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/api/plugins') {
    return pluginJson(res, 200, await listDashboardPluginsPayload());
  }

  if (!legacyAuthed && isHostOwnerOnlyPluginManagementRoute(req.method ?? 'GET', url.pathname)) {
    return pluginJson(res, 403, { ok: false, error: 'legacy_owner_required' });
  }

  const settingsMatch = url.pathname.match(/^\/api\/plugins\/([^/]+)\/settings$/);
  if (settingsMatch) {
    return handlePluginSettingsRequest(req, res, settingsMatch[1], {
      installedState: pluginId => {
        const record = requireInstalledPlugin(pluginId);
        return record && dashboardEntriesForRecord(record).length > 0 ? pluginRecordHash(record) : null;
      },
      resolveEntry: pluginId => resolvePluginPath(pluginRuntimeDir(pluginId), 'server/settings.js'),
      createConfig: createConfigApi,
      readBody: readJsonBody,
    });
  }

  let match = url.pathname.match(/^\/api\/plugins\/([^/]+)\/pin$/);
  if (match) {
    if (req.method !== 'PUT') return pluginJson(res, 405, { ok: false, error: 'method_not_allowed' });
    const pluginId = decodeURIComponent(match[1]);
    const record = requireInstalledPlugin(pluginId);
    if (!record) return pluginJson(res, 404, { ok: false, error: 'plugin_not_found' });
    if (dashboardEntriesForRecord(record).length === 0) {
      return pluginJson(res, 409, { ok: false, error: 'plugin_dashboard_not_found' });
    }
    let body: unknown;
    try { body = await readJsonBody(req); } catch { return pluginJson(res, 400, { ok: false, error: 'bad_json' }); }
    const pinned = pluginPinnedPatch(body);
    if (pinned === null) return pluginJson(res, 400, { ok: false, error: 'invalid_pinned' });
    await writeDashboardPluginPin(pluginId, pinned);
    return pluginJson(res, 200, { ok: true, ...(await listDashboardPluginsPayload()) });
  }

  match = url.pathname.match(/^\/api\/plugins\/([^/]+)\/global$/);
  if (match) {
    if (req.method !== 'PUT') return pluginJson(res, 405, { ok: false, error: 'method_not_allowed' });
    const pluginId = decodeURIComponent(match[1]);
    if (!requireInstalledPlugin(pluginId)) return pluginJson(res, 404, { ok: false, error: 'plugin_not_found' });
    let body: unknown;
    try { body = await readJsonBody(req); } catch { return pluginJson(res, 400, { ok: false, error: 'bad_json' }); }
    const enabled = pluginEnabledPatch(body);
    if (enabled === null) return pluginJson(res, 400, { ok: false, error: 'invalid_enabled' });
    try {
      await withPluginServiceLock(() => writeGlobalPluginBinding(pluginId, enabled));
    } catch (error) {
      const message = describePluginDependencyError(error);
      if (message) return pluginJson(res, 409, { ok: false, error: message });
      throw error;
    }
    return pluginJson(res, 200, { ok: true, ...(await listDashboardPluginsPayload()) });
  }

  match = url.pathname.match(/^\/api\/plugins\/([^/]+)\/bots\/([^/]+)$/);
  if (match) {
    if (req.method !== 'PUT') return pluginJson(res, 405, { ok: false, error: 'method_not_allowed' });
    const pluginId = decodeURIComponent(match[1]);
    const larkAppId = decodeURIComponent(match[2]);
    if (!requireInstalledPlugin(pluginId)) return pluginJson(res, 404, { ok: false, error: 'plugin_not_found' });
    let body: unknown;
    try { body = await readJsonBody(req); } catch { return pluginJson(res, 400, { ok: false, error: 'bad_json' }); }
    const enabled = pluginEnabledPatch(body);
    if (enabled === null) return pluginJson(res, 400, { ok: false, error: 'invalid_enabled' });
    if ((normalizePluginIdList(readGlobalConfig().plugins) ?? []).includes(pluginId)) {
      return pluginJson(res, 409, {
        ok: false,
        error: `插件 ${pluginId} 已全局启用；请先关闭全局启用，再按 Bot 配置。`,
      });
    }
    try {
      if (!await withPluginServiceLock(() => writeBotPluginBinding(pluginId, larkAppId, enabled))) {
        return pluginJson(res, 404, { ok: false, error: 'bot_not_found' });
      }
    } catch (error) {
      const message = describePluginDependencyError(error);
      if (message) return pluginJson(res, 409, { ok: false, error: message });
      throw error;
    }
    return pluginJson(res, 200, { ok: true, ...(await listDashboardPluginsPayload()) });
  }

  match = url.pathname.match(/^\/api\/plugins\/([^/]+)\/services\/(start|stop|restart)$/);
  if (match) {
    if (req.method !== 'POST') return pluginJson(res, 405, { ok: false, error: 'method_not_allowed' });
    const pluginId = decodeURIComponent(match[1]);
    const action = match[2];
    if (!requireInstalledPlugin(pluginId)) return pluginJson(res, 404, { ok: false, error: 'plugin_not_found' });
    const stopWithTeardown = async () => {
      authSessionConnections.closeSessionStreams(`plugin:${pluginId}`);
      try {
        return await stopPluginServices([pluginId]);
      } finally {
        authSessionConnections.closeSessionStreams(`plugin:${pluginId}`);
      }
    };
    const reports = action === 'start'
      ? await startPluginServices([pluginId])
      : action === 'restart'
        ? [...await stopWithTeardown(), ...await startPluginServices([pluginId])]
        : await stopWithTeardown();
    return pluginJson(res, 200, { ok: true, reports, ...(await listDashboardPluginsPayload()) });
  }

  return false;
}

const pluginMarket = createHostPluginMarket(id => {
  if (readGlobalConfig().plugins?.includes(id)) return true;
  return loadBotConfigsAllowMissingDefault().some(bot => bot.plugins?.includes(id));
});

function pluginProxyForbiddenPorts(): Set<number> {
  const ports = new Set<number>();
  if (boundDashboardPort > 0) ports.add(boundDashboardPort);
  const onlineAppIds = new Set<string>();
  for (const daemon of registry.list()) {
    onlineAppIds.add(daemon.larkAppId);
    if (daemon.ipcPort > 0) ports.add(daemon.ipcPort);
  }
  for (const row of aggregator.getSessions()) {
    if (!onlineAppIds.has(row.larkAppId)) continue;
    if (typeof row.proxyPort === 'number' && Number.isInteger(row.proxyPort) && row.proxyPort > 0) {
      ports.add(row.proxyPort);
    }
    if (row.status === 'closed' || row.status === 'dormant') continue;
    if (typeof row.webPort === 'number' && Number.isInteger(row.webPort) && row.webPort > 0) {
      ports.add(row.webPort);
    }
    const previewTarget = safeSessionPreviewTarget(row.previewTarget);
    if (previewTarget) {
      ports.add(previewTarget.port);
    }
  }
  return ports;
}

const pluginWebhookRoutes = createPluginWebhookRouteHandler({
  trustedProxyHops: dashboardH5AuthConfig.trustedProxyHops,
  resolveTarget: pluginId => resolveRunningPluginServiceTarget(pluginId, {
    readToken: readPluginWebhookToken,
    forbiddenPorts: pluginProxyForbiddenPorts,
  }),
});

const pluginServiceProxy = createPluginServiceProxyHandler({
  csrfTokens: controlCsrfTokens,
  isAuthSessionLive: terminalAuthSessionLive,
  resolveTarget: pluginId => resolveRunningPluginServiceTarget(pluginId, {
    forbiddenPorts: pluginProxyForbiddenPorts,
  }),
  bindStream: (authSessionId, pluginId, close) => {
    if (!terminalAuthSessionLive(authSessionId)) return false;
    return authSessionConnections.register(authSessionId, close, `plugin:${pluginId}`);
  },
});

// ─── HTTP routing ────────────────────────────────────────────────────────────

function authedToken(
  req: IncomingMessage,
  url: URL,
  activeToken: string | null,
): string | undefined {
  const q = url.searchParams.get('t');
  if (q && q === activeToken) return q;
  return parseCookie(req.headers.cookie);
}

async function proxyToDaemon(
  larkAppId: string, daemonPath: string, init: RequestInit,
): Promise<Response> {
  const d = registry.getByAppId(larkAppId);
  if (!d) {
    return new Response(JSON.stringify({ ok: false, error: 'daemon_offline', errorCode: 'daemon_offline' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
  }
  const method = String(init.method ?? 'GET').toUpperCase();
  const workflowPathTail = daemonPath.startsWith(`${WORKFLOW_DAEMON_IPC_ROUTE_PREFIX}/`)
    ? daemonPath.slice(WORKFLOW_DAEMON_IPC_ROUTE_PREFIX.length + 1)
    : '';
  const isWorkflowMutation = method === 'POST' &&
    /^[^/]+\/(?:start|cancel|retry|grant)(?:\?.*)?$/.test(workflowPathTail);
  if (!isWorkflowMutation) {
    // Non-workflow routes ride the shared trusted-host wrapper (route-bound
    // X-Botmux-Cli-* HMAC). Workflow mutations keep the domain-separated
    // full-envelope protocol below; the daemon admits that prefix through its
    // narrow capability aperture and the handler fail-closes on the envelope.
    return fetchDaemonIpc(d.ipcPort, daemonPath, init);
  }
  if (d.workflowIpcProtocol !== 'v1' || !d.bootInstanceId) {
    return new Response(JSON.stringify({
      ok: false,
      error: 'daemon_upgrade_required',
      message: 'target daemon does not advertise Workflow IPC v1; upgrade and restart all botmux processes',
    }), { status: 503, headers: { 'content-type': 'application/json' } });
  }
  const bodyRaw = init.body === undefined || init.body === null
    ? ''
    : typeof init.body === 'string'
      ? init.body
      : (() => { throw new Error('Workflow daemon mutation body must be a pre-serialized string'); })();
  const target: WorkflowDaemonIpcTarget = {
    larkAppId: d.larkAppId,
    ipcPort: d.ipcPort,
    bootInstanceId: d.bootInstanceId,
  };
  const authHeaders = workflowDaemonIpcHeaders({
    secret: SECRET,
    method,
    pathWithQuery: daemonPath,
    bodyRaw,
    target,
  });
  const workflowResponseAuth = {
    nonce: authHeaders['X-Botmux-Workflow-Ipc-Nonce']!,
    target,
  };
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(authHeaders)) {
    headers.set(key, value);
  }
  const upstream = await loopbackFetch(
    `http://127.0.0.1:${d.ipcPort}${daemonPath}`,
    { ...init, headers },
  );
  const responseBody = await upstream.text();
  const authenticated = verifyWorkflowDaemonIpcResponse({
    secret: SECRET,
    requestNonce: workflowResponseAuth.nonce,
    method,
    pathWithQuery: daemonPath,
    status: upstream.status,
    body: responseBody,
    target: workflowResponseAuth.target,
    signature: upstream.headers.get('x-botmux-workflow-ipc-response-signature'),
  });
  if (!authenticated) {
    return new Response(JSON.stringify({
      ok: false,
      error: 'daemon_response_unauthenticated',
      message: 'target daemon response did not verify as Workflow IPC v1',
    }), { status: 502, headers: { 'content-type': 'application/json' } });
  }
  return new Response(responseBody, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}

/** Authenticated adapter for helpers that receive a discovered daemon URL. */
function fetchDaemonUrl(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const port = Number(url.port);
  if (url.hostname !== '127.0.0.1' || !Number.isSafeInteger(port) || port <= 0) {
    return Promise.reject(new Error('daemon helper attempted a non-loopback URL'));
  }
  return fetchDaemonIpc(port, `${url.pathname}${url.search}`, init);
}

/** Create a Feishu group from the team UI: pick a creator daemon among the
 *  selected bots, proxy to its /api/groups/create, invite the requesting user.
 *  Surfaces invalidBotIds/invalidUserIds so the UI never implies a non-added
 *  bot/user joined. */
/** Live daemon-registry bots — authoritative source for THIS deployment's
 *  bots. cliId comes from the daemon descriptor, with bots.json as a
 *  compatibility fallback for descriptors written by older daemons. */
function configuredCliIds(): Map<string, string> {
  try {
    return new Map(loadBotConfigs().map(b => [b.larkAppId, b.cliId]));
  } catch {
    return new Map();
  }
}

/**
 * per-bot brand（feishu / lark）按 appId 的映射,供前端派生飞书后台深链 host。
 * 失败安全逻辑在 brandMapByAppId（返回空 Map,与 configuredCliIds /
 * configuredBotAgentFields 同款兜底,见其 doc）——冷缓存 /api/groups 与
 * /api/bots 仍走 DaemonRegistry 降级 roster,前端 normalizeBrand 兜底 feishu。
 */
function configuredBrands(configs?: readonly BotConfig[]): Map<string, string | undefined> {
  if (configs) return new Map(configs.map(bot => [bot.larkAppId, bot.brand]));
  return brandMapByAppId(loadBotConfigs);
}

function configuredTransportModes(configs?: readonly BotConfig[]): Map<string, 'direct' | 'hosted'> {
  try {
    return new Map((configs ?? loadBotConfigs()).map(bot => [
      bot.larkAppId,
      bot.larkTransport?.mode === 'hosted' ? 'hosted' : 'direct',
    ]));
  } catch {
    return new Map();
  }
}

/** Raw-only boolean projection: recovery metadata itself never leaves the service. */
function configuredRevertDirectPending(raw?: any[]): Set<string> {
  try {
    return new Set((raw ?? readBotsJsonOrEmpty(BOTS_JSON_PATH))
      .filter(row => typeof row?.larkAppId === 'string' && row.hostedRevertPending !== undefined)
      .map(row => String(row.larkAppId)));
  } catch {
    return new Set();
  }
}

function configuredBotAgentFields(configs?: readonly BotConfig[]): Map<string, ConfiguredBotAgentFields> {
  try {
    return new Map((configs ?? loadBotConfigs()).map(b => [b.larkAppId, {
      cliId: b.cliId,
      apiOnly: b.apiOnly,
      cliRuntime: b.cliRuntime,
      // loadBotConfigs mirrors structured runtime.executable into this legacy
      // field in memory. Only forward a genuine path-only config to the private
      // Bot Defaults endpoint.
      cliPathOverride: b.cliRuntime ? undefined : b.cliPathOverride,
      wrapperCli: b.wrapperCli,
      cliLaunchMode: b.cliLaunchMode,
      model: b.model,
      traexAutoModel: b.traexAutoModel,
      modelBackendVariant: b.modelBackendVariant,
      reasoningEffort: b.reasoningEffort,
      codexProfile: b.codexProfile ?? undefined,
      serviceTier: b.serviceTier,
      nativeSubagentRuntime: b.nativeSubagentRuntime,
      turnTimeoutMs: b.turnTimeoutMs,
      dshRuntime: b.dshRuntime,
      dshProfile: b.dshProfile,
      qoderPermissionMode: b.qoderPermissionMode,
      disableCliBypass: b.disableCliBypass,
      cliConfigDir: b.cliConfigDir,
      codexAdoptHistoryDir: b.codexAdoptHistoryDir,
    }]));
  } catch {
    return new Map();
  }
}

type QuotaFallbackStartupBlock = { reason: 'quota_fallback_cycle'; cycle: string[] };
type RetiredCliStartupBlock = { reason: 'retired_cli'; cliId: string; label: string; replacement?: string };

/** File-backed Bot Defaults rows keep recovery possible when a daemon was
 * deliberately skipped during startup. The dashboard itself is online, so it
 * can expose the raw cyclic handoff edge and persist the repair without asking
 * the unavailable daemon to proxy its own configuration. */
async function configuredBotDefaultsRecoveryRows(
  onlineAppIds: ReadonlySet<string>,
  snapshot: BotDefaultsConfigSnapshot,
  audience: { hostOwner: boolean },
): Promise<any[]> {
  try {
    const { configs, raw, botIndexByConfig } = snapshot;
    const rawByAppId = new Map(raw.map(entry => [String(entry?.larkAppId ?? ''), entry]));
    const cycles = findQuotaFallbackCycles(raw);
    const blockByAppId = new Map<string, QuotaFallbackStartupBlock>();
    for (const cycle of cycles) {
      for (const appId of cycle.slice(0, -1)) {
        blockByAppId.set(appId, { reason: 'quota_fallback_cycle', cycle });
      }
    }
    const persistedNames = readPersistedBotNameMap(config.session.dataDir);
    const nameOf = dashboardBotNameLookup(configs);
    // The loader leaves rows on a removed CLI out of `configs`; show them
    // anyway so the owner sees why the Bot is down. Parse through a supported
    // placeholder only to fill the row, then restore the real retired cliId.
    // A CLI without a direct successor must not invent a replacement in the
    // recovery payload: the placeholder is never exposed or applied.
    const retiredRows: Array<{ bot: BotConfig; botIndex: number; block: RetiredCliStartupBlock }> = [];
    for (const retired of findRetiredCliBots(raw)) {
      const entry = raw[retired.index];
      const metadata = retiredCli(retired.cliId)!;
      const replacement = metadata.replacement;
      try {
        const placeholderCliId = replacement ?? 'claude-code';
        const [parsed] = parseBotConfigsFromText(JSON.stringify([{ ...entry, cliId: placeholderCliId }]));
        if (!parsed) continue;
        retiredRows.push({
          bot: { ...parsed, cliId: retired.cliId as CliId },
          botIndex: retired.index,
          block: {
            reason: 'retired_cli', cliId: retired.cliId, label: metadata.label,
            ...(replacement ? { replacement } : {}),
          },
        });
      } catch { /* a row that is invalid besides its cliId stays hidden, as before */ }
    }
    return [
      ...configs.map(bot => {
        const botIndex = botIndexByConfig.get(bot);
        if (botIndex === undefined) throw new Error('Parsed Bot is missing its raw config index');
        return { bot, botIndex, block: blockByAppId.get(bot.larkAppId) as QuotaFallbackStartupBlock | RetiredCliStartupBlock | undefined };
      }),
      ...retiredRows,
    ]
      .filter(({ bot }) => !onlineAppIds.has(bot.larkAppId))
      .map(({ bot, botIndex, block }) => {
        const rawEntry = rawByAppId.get(bot.larkAppId);
        const payload = botDefaultsPayload({
          larkAppId: bot.larkAppId,
          botName: nameOf(bot.larkAppId) ?? bot.name ?? null,
          cliId: bot.cliId,
          apiOnly: bot.apiOnly,
          brand: bot.brand,
          transportMode: bot.larkTransport?.mode === 'hosted' ? 'hosted' : 'direct',
          revertDirectPending: rawEntry?.hostedRevertPending !== undefined,
          cliRuntime: bot.cliRuntime,
          cliPathOverride: bot.cliRuntime ? undefined : bot.cliPathOverride,
          wrapperCli: bot.wrapperCli,
          cliLaunchMode: bot.cliLaunchMode,
          model: bot.model,
          traexAutoModel: bot.traexAutoModel,
          codexRpcInput: bot.codexRpcInput,
          modelBackendVariant: bot.modelBackendVariant,
          reasoningEffort: bot.reasoningEffort,
          codexProfile: bot.codexProfile ?? null,
          serviceTier: bot.serviceTier,
          nativeSubagentRuntime: bot.nativeSubagentRuntime,
          turnTimeoutMs: bot.turnTimeoutMs,
          dshRuntime: bot.dshRuntime,
          dshProfile: bot.dshProfile,
          qoderPermissionMode: bot.qoderPermissionMode,
          disableCliBypass: bot.disableCliBypass,
          cliConfigDir: bot.cliConfigDir,
          codexAdoptHistoryDir: bot.codexAdoptHistoryDir,
          promptInjection: bot.promptInjection,
          compiledWiki: bot.compiledWiki,
        }, {
          displayName: bot.displayName ?? null,
          larkBotName: persistedNames.get(bot.larkAppId) ?? null,
          defaultOncall: bot.defaultOncall,
          commandTriggersConfigured: Boolean(bot.commandTriggers?.commands.length),
          blockedUsersConfigured: Boolean(bot.blockedUsers?.length),
          // 离线行也要带上磁盘里的保存值（如竖放排版、默认关的 larkToolBinding），
          // 否则 daemon 不在线时 Dashboard 会把已保存的非默认态显示回默认态。
          ...sparseOverridesFromRawBotConfig(rawEntry, audience),
        }, undefined, audience);
        return {
          ...payload,
          botIndex,
          online: false,
          ...(block ? { startupBlocked: block } : {}),
        };
      });
  } catch {
    return [];
  }
}

function liveBots(): { larkAppId: string; botName: string; cliId?: string; larkTransportEnabled?: boolean }[] {
  const ids = configuredCliIds();
  // core-only (apiOnly) bots have no Feishu transport → flag them so the
  // aggregated roster (and any spoke pulling it) can exclude them from group
  // membership/creation (#668). Mirror federation-spoke-api's spoke-side advert.
  // FAIL-CLOSED: config unreadable → apiOnlyIds=null → resolveLiveBotTransport
  // marks every bot transport=false (a remote consumer then won't invite any),
  // because we cannot confirm transport for a roster federated off-box. (Do NOT
  // fail-open here like the local isNoTransportBot: that has a config backstop
  // beside it; a remote spoke consuming this roster has none.)
  let apiOnlyIds: Set<string> | null;
  try { apiOnlyIds = new Set(loadBotConfigs().filter(b => b.apiOnly === true).map(b => b.larkAppId)); }
  catch { apiOnlyIds = null; }
  const base = registry.list().map(d => {
    const b = withConfiguredCliId(d, ids);
    return { larkAppId: b.larkAppId, botName: b.botName, cliId: b.cliId };
  });
  return resolveLiveBotTransport(base, apiOnlyIds);
}

async function createTeamGroup(args: { name: string; larkAppIds: string[]; userOpenId?: string; preferredCreator?: string; ownerUnionIds?: string[]; transferOwnerUnionId?: string; roleProfileId?: string }): Promise<TeamGroupCreateResult & {
  autoInviteUnavailable?: boolean;
}> {
  const selectedIds = Array.from(new Set(args.larkAppIds.filter(Boolean)));
  if (selectedIds.length === 0) return { ok: false, error: 'no_bots_selected' };
  // Only auto-invite the web user when their paired bot is the creator (open_id
  // is scoped to that app); otherwise create the group but don't forward a
  // wrong-scope open_id — UI will flag autoInviteUnavailable.
  // Two DISTINCT predicates — conflating them regressed federation:
  //  • isNoTransportBot: a bot with no Feishu transport (core-only apiOnly).
  //    Checked from LOCAL config AND, for a remote federated bot, from the
  //    aggregated roster's `larkTransportEnabled === false` (propagated
  //    spoke→sync→store→roster). undefined/absent (legacy spoke) → normal.
  //    Does NOT require local-registry presence, so a remote normal bot stays.
  //  • canBeCreator: creator must be a locally-online daemon AND have transport
  //    (getBotClient throws for apiOnly). Remote bots can be members, not creator.
  let noTransportRosterIds = new Set<string>();
  try {
    noTransportRosterIds = new Set(
      buildFederatedRoster(config.session.dataDir, undefined, undefined, undefined, liveBots())
        .bots.filter(b => b.larkTransportEnabled === false).map(b => b.larkAppId),
    );
  } catch { /* roster unavailable → rely on local config only */ }
  const isNoTransportBot = (id: string): boolean => {
    if (noTransportRosterIds.has(id)) return true;
    try { return loadBotConfigs().find(b => b.larkAppId === id)?.apiOnly === true; }
    catch { return false; }
  };
  const canBeCreator = (id: string): boolean => !!registry.getByAppId(id) && !isNoTransportBot(id);
  const plan = planGroupCreator(
    selectedIds,
    args.preferredCreator,
    canBeCreator,
    (ids) => {
      const p = pickCreatorForGroup(ids.filter(canBeCreator), (id) => {
        const d = registry.getByAppId(id);
        return d ? { larkAppId: d.larkAppId, resolvedAllowedUsers: d.resolvedAllowedUsers ?? [] } : undefined;
      });
      return p ? p.creatorLarkAppId : null;
    },
  );
  if (!plan.creatorLarkAppId) return { ok: false, error: 'no_online_daemon' };
  const userOpenIds = plan.inviteUser && args.userOpenId ? [args.userOpenId] : [];
  try {
    // Exclude ONLY apiOnly bots from the member payload (they have no Feishu
    // identity to invite). Federation remote NORMAL bots stay — the fix for the
    // creator-predicate regression that also dropped them.
    const memberIds = selectedIds.filter(id => !isNoTransportBot(id));
    const upstream = await proxyToDaemon(plan.creatorLarkAppId, '/api/groups/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildTeamGroupCreatePayload({
        name: args.name,
        larkAppIds: memberIds,
        userOpenIds,
        ownerUnionIds: args.ownerUnionIds ?? [],
        transferOwnerUnionId: args.transferOwnerUnionId,
        roleProfileId: args.roleProfileId,
      })),
    });
    const text = await upstream.text();
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch { /* leave null */ }
    if (!upstream.ok || !parsed?.ok || typeof parsed.chatId !== 'string') {
      return { ok: false, error: parsed?.error ?? `group_create_http_${upstream.status}` };
    }
    groupsMatrixSnapshot.invalidate();
    return {
      ok: true,
      chatId: parsed.chatId,
      creator: plan.creatorLarkAppId,
      shareLink: typeof parsed.shareLink === 'string' ? parsed.shareLink : undefined,
      invalidBotIds: parsed.invalidBotIds ?? [],
      invalidUserIds: parsed.invalidUserIds ?? [],
      invalidOwnerUnionIds: parsed.invalidOwnerUnionIds ?? [],
      ownerTransferredTo: parsed.ownerTransferredTo ?? null,
      transferError: parsed.transferError ?? null,
      notifyMessageId: parsed.notifyMessageId ?? null,
      notifyError: parsed.notifyError ?? null,
      autoInviteUnavailable: !plan.inviteUser,
    };
  } catch {
    return { ok: false, error: 'group_create_proxy_failed' };
  }
}

async function transferTeamGroupOwner(args: {
  creatorLarkAppId: string;
  chatId: string;
  transferOwnerUnionId: string;
}): Promise<TeamGroupOwnerTransferResult> {
  try {
    const upstream = await proxyToDaemon(args.creatorLarkAppId, '/api/groups/transfer-owner', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: args.chatId, ownerUnionId: args.transferOwnerUnionId }),
    });
    const parsed = await upstream.json().catch(() => null) as any;
    if (!upstream.ok || !parsed?.ok) {
      return {
        ownerTransferredTo: null,
        transferError: parsed?.error ?? `owner_transfer_http_${upstream.status}`,
      };
    }
    groupsMatrixSnapshot.invalidate();
    return {
      ownerTransferredTo: parsed.ownerTransferredTo ?? null,
      transferError: parsed.transferError ?? null,
      notifyMessageId: parsed.notifyMessageId ?? null,
      notifyError: parsed.notifyError ?? null,
    };
  } catch {
    return { ownerTransferredTo: null, transferError: 'owner_transfer_proxy_failed' };
  }
}

/** Dashboard has no daemon-local BotRegistry. Resolve personal feed-group
 * credentials against the matching daemon's live allowlist, then fall back to
 * this app's configured owner when no open_id is available, matching daemon
 * feed-group calls. A resolved owner takes precedence over a removed one. */
function withFeedGroupOwner(bot: BotConfig): BotConfig {
  const allowed = registry.getByAppId(bot.larkAppId)?.resolvedAllowedUsers ?? [];
  const ownerOpenId = bot.ownerOpenId && allowed.includes(bot.ownerOpenId)
    ? bot.ownerOpenId
    : (allowed.find(id => id.startsWith('ou_')) ?? bot.ownerOpenId);
  if (!ownerOpenId) {
    throw new FeedGroupApiError(
      '无法确认该机器人的负责人，请确认机器人已上线且管理员身份解析成功。',
      'feed_group_owner_unresolved',
      409,
    );
  }
  return { ...bot, ownerOpenId };
}

function lifecycleBotIds(connector: ConnectorDefinition): string[] {
  return Array.from(new Set([connector.target.botId, ...(connector.target.botIds ?? [])].filter(Boolean)));
}

async function createLifecycleGroupForWebhook(
  connector: ConnectorDefinition,
  args: { dedupKey: string; groupName: string },
): Promise<{ chatId: string; creatorLarkAppId?: string }> {
  const selectedIds = lifecycleBotIds(connector);
  const pick = pickCreatorForGroup(selectedIds, (id) => {
    const d = registry.getByAppId(id);
    return d ? { larkAppId: d.larkAppId, resolvedAllowedUsers: d.resolvedAllowedUsers ?? [] } : undefined;
  });
  if (!pick) throw new Error('no_online_daemon');
  const creator = registry.getByAppId(pick.creatorLarkAppId);
  if (!creator) throw new Error('creator_daemon_offline');
  // Pull the creator bot's authorized humans (allowedUsers) into the auto-created
  // group so a person — not just bots — is in the room. allowedUsers stores both
  // union_ids (on_, tenant-stable) and legacy open_ids (ou_, creator-app-scoped);
  // route each to the matching invite channel. @-notify the first open_id if any.
  const allowed = creator.resolvedAllowedUsers ?? [];
  const ownerUnionIds = allowed.filter(u => u.startsWith('on_'));
  const userOpenIds = allowed.filter(u => u.startsWith('ou_'));
  const upstream = await fetchDaemonIpc(creator.ipcPort, '/api/groups/create', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: args.groupName,
      larkAppIds: selectedIds,
      ...(ownerUnionIds.length > 0 ? { ownerUnionIds } : {}),
      ...(userOpenIds.length > 0 ? { userOpenIds } : {}),
      ...(userOpenIds[0] ? { notifyOwnerOpenId: userOpenIds[0] } : {}),
    }),
  });
  const text = await upstream.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* leave null */ }
  if (!upstream.ok || !parsed?.ok || typeof parsed.chatId !== 'string') {
    throw new Error(parsed?.error ?? `group_create_http_${upstream.status}`);
  }
  groupsMatrixSnapshot.invalidate();
  return { chatId: parsed.chatId, creatorLarkAppId: parsed.creator ?? pick.creatorLarkAppId };
}

/**
 * Build the per-(chat × bot) coverage matrix shared by `GET /api/groups`
 * (browser) and `GET /__daemon/groups-matrix` (Route B). Pure aggregation,
 * always returns the raw (unscrubbed) view — the browser route applies its
 * `redactGroupsForPublic` scrub on top when the caller is unauthed.
 */
async function buildGroupsMatrix(): Promise<GroupsMatrix> {
  const out = new Map<string, any>();
  const unread = new Set<string>();
  const cliIds = configuredCliIds();
  const onlineBots = [...registry.list()]
    .map(b => withConfiguredCliId(b, cliIds))
    .sort((a, b) => a.botIndex - b.botIndex);
  await Promise.all(onlineBots.map(async d => {
    try {
      const r = await fetchDaemonIpc(d.ipcPort, '/api/groups');
      if (!r.ok) {
        unread.add(d.larkAppId);
        return;
      }
      const j = await r.json() as { chats?: any[] } | null;
      if (!Array.isArray(j?.chats)) {
        unread.add(d.larkAppId);
        return;
      }
      for (const c of j.chats) {
        if (typeof c?.chatId !== 'string' || !c.chatId.trim()) {
          unread.add(d.larkAppId);
          continue;
        }
        const {
          oncallChat,
          defaultModels, serialInput, idleClose, replyMode, groupChatPolicy, agentCliId, agentModel, agentReasoningEffort, agentServiceTier,
          firstSeenAt,
          hasRole,
          hasMessageListener,
          hasMessageListenerConfig,
          observedBotNames,
          pinStreamingCardMasterEnabled,
          pinStreamingCardChatEnabled,
          pinStreamingCardEffectiveEnabled,
          streamingCardMasterEnabled,
          streamingCardChatEnabled,
          streamingCardEffectiveEnabled,
          ...chatBase
        } = c;
        const cur = out.get(c.chatId) ?? {
          ...chatBase,
          memberBots: [] as any[],
          _firstSeenAt: null as number | null,
          observedBotNames: [] as string[],
        };
        adoptSessionGroupFields(cur, chatBase);
        if (Array.isArray(observedBotNames) && observedBotNames.length > 0) {
          cur.observedBotNames = [...new Set([...(cur.observedBotNames ?? []), ...observedBotNames])];
        }
        cur.memberBots.push({
          larkAppId: d.larkAppId,
          botName: d.botName,
          cliId: d.cliId,
          inChat: true,
          oncallChat: oncallChat ?? null,
          defaultModels: defaultModels ?? {},
          serialInput: groupSerialInputOrOff(serialInput),
          idleClose,
          ...(replyMode ? { replyMode } : {}),
          ...(groupChatPolicy ? { groupChatPolicy } : {}),
          agentCliId, agentModel, agentReasoningEffort, agentServiceTier,
          hasRole: hasRole ?? false,
          hasMessageListener: hasMessageListener ?? false,
          hasMessageListenerConfig: hasMessageListenerConfig ?? hasMessageListener ?? false,
          pinStreamingCardMasterEnabled: pinStreamingCardMasterEnabled ?? false,
          pinStreamingCardChatEnabled: pinStreamingCardChatEnabled ?? true,
          pinStreamingCardEffectiveEnabled: pinStreamingCardEffectiveEnabled ?? false,
          streamingCardMasterEnabled: streamingCardMasterEnabled ?? true,
          streamingCardChatEnabled: streamingCardChatEnabled ?? true,
          streamingCardEffectiveEnabled: streamingCardEffectiveEnabled ?? true,
        });
        if (typeof firstSeenAt === 'number') {
          cur._firstSeenAt = cur._firstSeenAt === null
            ? firstSeenAt
            : Math.min(cur._firstSeenAt, firstSeenAt);
        }
        out.set(c.chatId, cur);
      }
    } catch { unread.add(d.larkAppId); }
  }));
  for (const c of out.values()) {
    const present = new Set<string>(c.memberBots.map((mb: any) => mb.larkAppId));
    for (const b of onlineBots) {
      if (!present.has(b.larkAppId)) {
        c.memberBots.push({
          larkAppId: b.larkAppId,
          botName: b.botName,
          cliId: b.cliId,
          inChat: false,
          oncallChat: null,
          hasRole: false,
          hasMessageListener: false,
        });
      }
    }
  }
  const chats = [...out.values()]
    .sort((a, b) => {
      const ta = a._firstSeenAt ?? 0;
      const tb = b._firstSeenAt ?? 0;
      if (tb !== ta) return tb - ta;
      return (a.name ?? a.chatId).localeCompare(b.name ?? b.chatId);
    })
    .map(({ _firstSeenAt, ...rest }) => rest);
  // brand 是 bots.json 的 per-bot 字段（DaemonRegistry 的心跳态不带它），
  // 从 configuredBrands（失败安全,返空 Map）按 appId 补进 summary,供前端
  // 派生飞书后台深链 host；冷缓存 / 缺配置时前端 normalizeBrand 兜底 feishu。
  const brandByAppId = configuredBrands();
  const bots = onlineBots.map(d => botSummaryPayload({ ...d, brand: brandByAppId.get(d.larkAppId) }));
  const unavailableBotIds = onlineBots.filter(bot => unread.has(bot.larkAppId)).map(bot => bot.larkAppId);
  return { chats, bots, ...(unavailableBotIds.length ? { unavailableBotIds } : {}) };
}

/**
 * Close every active session matching `pred` by routing to its owning daemon.
 * Used after disband (close all sessions in chat) and leave (close only the
 * leaving bot's sessions in chat) so the UI doesn't end up with zombie workers
 * pointing at a chat the bot can no longer post into.
 */
async function closeSessionsMatching(
  pred: (s: any) => boolean,
): Promise<{ sessionId: string; ok: boolean; error?: string; residual?: ParsedCloseResidual }[]> {
  const matching = aggregator.getSessions().filter(s => s.status !== 'closed' && pred(s));
  return Promise.all(matching.map(async s => {
    try {
      const upstream = await proxyToDaemon(
        s.larkAppId as string,
        `/api/sessions/${encodeURIComponent(s.sessionId)}/close`,
        { method: 'POST', signal: AbortSignal.timeout(dashboardSessionActionTimeoutMs('close')) },
      );
      const text = await upstream.text();
      let body: any = null;
      try { body = JSON.parse(text); } catch { /* tolerate */ }
      const residual = body?.ok ? parseCloseResidual(body) : undefined;
      return {
        sessionId: s.sessionId as string,
        ok: !!body?.ok,
        ...(residual ? { residual } : {}),
        error: body?.ok ? undefined : (body?.error ?? `http_${upstream.status}`),
      };
    } catch (e: any) {
      return { sessionId: s.sessionId as string, ok: false, error: e?.message ?? String(e) };
    }
  }));
}

/**
 * Shared loopback-HMAC gate for the `/__cli/*` endpoints. Returns `{ ok: true }`
 * on success, or a ready-to-send `{ status, body }` error otherwise.
 *
 * The HMAC is bound to `method + pathname + the port WE actually bound`
 * (`boundDashboardPort`, not the attacker-controllable Host header). That scopes
 * a captured credential to this exact route on this exact dashboard, so a
 * malicious local server handed a `botmux dashboard` discovery probe can't
 * forward those headers to a different `/__cli/*` route or to the real dashboard
 * on another port. See {@link cliAuthBind}.
 */
function verifyCliRequest(req: IncomingMessage, pathname: string):
  | { ok: true }
  | { ok: false; status: number; body: Record<string, unknown> } {
  const ts = req.headers['x-botmux-cli-ts'];
  const nonce = req.headers['x-botmux-cli-nonce'];
  const sig = req.headers['x-botmux-cli-auth'];
  if (typeof ts !== 'string' || typeof nonce !== 'string' || typeof sig !== 'string') {
    return { ok: false, status: 400, body: { error: 'missing_headers' } };
  }
  const remote = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const bind = cliAuthBind(req.method ?? 'POST', pathname, boundDashboardPort);
  let secret: string | null;
  try {
    secret = loadDashboardSecret(SECRET_PATH);
  } catch {
    return { ok: false, status: 401, body: { error: 'unauthorized', reason: 'secret_unavailable' } };
  }
  if (!secret) return { ok: false, status: 401, body: { error: 'unauthorized', reason: 'secret_unavailable' } };
  const r = verifyHmac(secret, { ts, nonce, sig }, remote, bind);
  if (!r.ok) return { ok: false, status: 401, body: { error: 'unauthorized', reason: r.reason } };
  return { ok: true };
}

/** Build the dashboard URL(s) for a token, using the actually-bound port. The
 *  primary `url` routes through the central-platform machine subdomain when
 *  远程访问 is on and this host is bound (see buildDashboardUrls). The response
 *  also carries `platformHosted`, which tells the CLI whether the token may be
 *  stripped from a link shown to a human — only THIS process knows which base it
 *  used, so it must say so rather than let callers re-derive it. `localUrl`
 *  carries the direct host:port fallback in that case (undefined otherwise). */
function dashboardUrlsFor(token: string): DashboardUrls {
  return buildDashboardUrls({ host: config.dashboard.externalHost, port: boundDashboardPort, token });
}

type SkillJobStatus = 'running' | 'succeeded' | 'failed';
interface SkillJob {
  id: string;
  type: 'install' | 'update';
  status: SkillJobStatus;
  createdAt: string;
  updatedAt: string;
  skill?: SkillPackage;
  skills?: SkillPackage[];
  error?: string;
}

const skillJobs = new Map<string, SkillJob>();
const MAX_SKILL_JOBS = 50;

function publicSkillJob(job: SkillJob): Record<string, unknown> {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    skill: job.skill ? sanitizeSkillForDashboard(job.skill) : undefined,
    skills: job.skills?.map(sanitizeSkillForDashboard),
    error: job.error,
  };
}

function trimSkillJobs(): void {
  const jobs = [...skillJobs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  while (jobs.length > MAX_SKILL_JOBS) {
    const old = jobs.shift();
    if (old) skillJobs.delete(old.id);
  }
}

function startSkillJob(type: SkillJob['type'], run: () => Promise<SkillPackage | SkillPackage[]>): SkillJob {
  const now = new Date().toISOString();
  const job: SkillJob = {
    id: randomBytes(8).toString('hex'),
    type,
    status: 'running',
    createdAt: now,
    updatedAt: now,
  };
  skillJobs.set(job.id, job);
  trimSkillJobs();
  setImmediate(() => void (async () => {
    try {
      const result = await run();
      if (Array.isArray(result)) {
        job.skills = result;
        job.skill = result[0];
      } else {
        job.skill = result;
        job.skills = [result];
      }
      job.status = 'succeeded';
      const audits = (job.skills ?? []).map(skill => {
        try {
          return buildSkillInstallAuditSummary(skill);
        } catch {
          return {
            name: skill.name,
            sourceType: skill.source.type,
            auditError: 'static_scan_failed',
          };
        }
      });
      logger.info('[skills:audit] job succeeded', {
        jobId: job.id,
        operation: type,
        skills: audits,
      });
    } catch (err: any) {
      job.error = redactGitUrlCredentials(err?.message ?? String(err));
      job.status = 'failed';
      logger.warn('[skills:audit] job failed', {
        jobId: job.id,
        operation: type,
        error: job.error,
      });
    } finally {
      job.updatedAt = new Date().toISOString();
      trimSkillJobs();
    }
  })());
  return job;
}

function dashboardSkillCliIds(): CliId[] {
  const ids = new Set<CliId>();
  // Always scan all known CLI skill dirs, not just configured bots — users may
  // want to discover codex/trae/... skills even before creating a bot for them.
  // Derived from the closed Record<CliId,…> in the registry — a hand-typed
  // literal here silently omitted reasonix and mojo, hiding their skill dirs.
  for (const cliId of ALL_CLI_IDS) ids.add(cliId);
  try {
    for (const cliId of configuredCliIds().values()) ids.add(cliId as CliId);
  } catch {
    // Fall back to daemon descriptors below when persistent config is unavailable.
  }
  for (const bot of registry.list()) {
    if (bot.cliId) ids.add(bot.cliId as CliId);
  }
  return [...ids];
}

function dashboardSkillsPayload(): Record<string, unknown> {
  const globalSkills = readGlobalConfig().skills ?? {};
  const nativeSkillGroups = discoverNativeCliSkillGroups(dashboardSkillCliIds())
    .map(group => ({
      ...group,
      skills: group.skills.map(sanitizeSkillForDashboard),
    }));
  return {
    skills: Object.values(readSkillRegistry().skills)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(sanitizeSkillForDashboard),
    nativeSkillGroups,
    trustProjectSkills: globalSkills.trustProjectSkills ?? 'off',
    delivery: globalSkills.delivery ?? 'auto',
  };
}

// --- Skill pack dashboard helpers ------------------------------------------

function parseOwnerEntries(raw: string): string[] {
  const entries: string[] = [];
  for (const segment of raw.split(/[,，;；\r\n]+/)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    // Preserve space-formatted international mobile numbers like "+86 130-1111-2222"
    // while still splitting whitespace-separated non-mobile lists like "ou_a ou_b".
    if (isMobileEntry(trimmed)) {
      entries.push(trimmed);
    } else {
      for (const token of trimmed.split(/\s+/)) {
        if (token) entries.push(token);
      }
    }
  }
  return entries;
}

function loadBotConfigsAllowMissingDefault(): BotConfig[] {
  if (!process.env.BOTS_CONFIG && !existsSync(BOTS_JSON_PATH)) return [];
  return loadBotConfigs();
}

function loadBotConfigsSafe(): BotConfig[] {
  try { return loadBotConfigs(); } catch { return []; }
}

function botsReferencingPack(packId: string, bots: BotConfig[]): Array<{ larkAppId: string; botName: string }> {
  const selector = `pack:${packId}`;
  return bots
    .filter((bot) => Array.isArray(bot.skills?.include) && bot.skills!.include!.includes(selector as SkillSelector))
    .map((bot) => ({ larkAppId: bot.larkAppId, botName: bot.name ?? bot.larkAppId }))
    .sort((a, b) => a.botName.localeCompare(b.botName));
}

function parsePackInput(body: unknown): { id: string; name: string; description?: string; tags?: string[]; include: Array<`skill:${string}`> } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SkillPackStoreError({ code: 'SKILL_PACK_INVALID', reason: 'body must be an object' });
  const b = body as Record<string, unknown>;
  return {
    id: typeof b.id === 'string' ? b.id : '',
    name: typeof b.name === 'string' ? b.name : '',
    description: typeof b.description === 'string' ? b.description : undefined,
    tags: Array.isArray(b.tags) ? b.tags as string[] : undefined,
    include: Array.isArray(b.include) ? b.include as Array<`skill:${string}`> : [],
  };
}

function parsePackUpdate(body: unknown): { name?: string; description?: string | null; tags?: string[] | null; include?: Array<`skill:${string}`>; expectedRevision?: number } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SkillPackStoreError({ code: 'SKILL_PACK_INVALID', reason: 'body must be an object' });
  const b = body as Record<string, unknown>;
  return {
    name: typeof b.name === 'string' ? b.name : undefined,
    description: b.description === null ? null : typeof b.description === 'string' ? b.description : undefined,
    tags: b.tags === null ? null : Array.isArray(b.tags) ? b.tags as string[] : undefined,
    include: Array.isArray(b.include) ? b.include as Array<`skill:${string}`> : undefined,
    expectedRevision: typeof b.expectedRevision === 'number' ? b.expectedRevision : undefined,
  };
}

function packErrorStatus(err: unknown): number {
  if (err instanceof SkillPackStoreError) {
    switch (err.detail.code) {
      case 'SKILL_PACK_NOT_FOUND': return 404;
      case 'SKILL_PACK_ID_CONFLICT': return 409;
      case 'SKILL_PACK_REVISION_CONFLICT': return 409;
      case 'SKILL_PACK_IN_USE': return 409;
      default: return 400;
    }
  }
  return 400;
}

function packErrorBody(err: unknown): { ok: false; error: string; [key: string]: unknown } {
  if (err instanceof SkillPackStoreError) {
    const d = err.detail;
    const body: { ok: false; error: string; [key: string]: unknown } = { ok: false, error: d.code };
    if (d.code === 'SKILL_PACK_REVISION_CONFLICT') body.current = d.current;
    if (d.code === 'SKILL_PACK_INVALID') body.reason = d.reason;
    if (d.code === 'SKILL_PACK_INVALID_SELECTOR') body.selector = d.selector;
    return body;
  }
  return {
    ok: false,
    error: 'internal_error',
    detail: redactGitUrlCredentials(err instanceof Error ? err.message : String(err)),
  };
}

function mergeSkillReferenceBot(refs: Map<string, SkillReferenceBot>, ref: SkillReferenceBot): void {
  const current = refs.get(ref.larkAppId);
  if (!current) {
    refs.set(ref.larkAppId, { ...ref });
    return;
  }
  current.direct ||= ref.direct;
}

async function dashboardSkillReferencesMany(skillNames: readonly string[]): Promise<Map<string, SkillReferenceSummary>> {
  const uniqueNames = [...new Set(skillNames)];
  const refsBySkill = new Map(uniqueNames.map(name => [name, new Map<string, SkillReferenceBot>()]));
  let packs: Record<string, SkillPack> | undefined;
  try {
    packs = readSkillPackRegistry().packs;
  } catch {
    // packs.json may be absent; fall back to direct-only analysis.
  }
  try {
    const configuredBots = loadBotConfigs();
    for (const name of uniqueNames) {
      const refs = refsBySkill.get(name)!;
      for (const ref of analyzeSkillReferences(name, { bots: configuredBots, packs }).bots) mergeSkillReferenceBot(refs, ref);
    }
  } catch {
    // Fall back to online daemon data below when the dashboard process cannot
    // read persistent bot config.
  }

  const onlineBots = [...registry.list()].sort((a, b) => a.botIndex - b.botIndex);
  const onlineConfigs = await Promise.all(onlineBots.map(async d => {
    try {
      const r = await fetchDaemonIpc(d.ipcPort, '/api/bot-default-oncall', {
        signal: AbortSignal.timeout(1_500),
      });
      if (!r.ok) return null;
      const j = await r.json() as any;
      return { larkAppId: d.larkAppId, botName: d.botName ?? j.botName ?? d.larkAppId, skills: j.skills as BotSkillPolicy | null | undefined };
    } catch {
      return null;
    }
  }));
  const availableOnlineConfigs = onlineConfigs.filter(config => config !== null);
  for (const name of uniqueNames) {
    const refs = refsBySkill.get(name)!;
    for (const ref of analyzeSkillReferences(name, { bots: availableOnlineConfigs, packs }).bots) mergeSkillReferenceBot(refs, ref);
  }
  return new Map([...refsBySkill].map(([name, refs]) => [name, {
    bots: [...refs.values()].sort((a, b) => a.botName.localeCompare(b.botName)),
    packs: packsContainingSkill(name, packs),
  }]));
}

async function dashboardSkillReferences(skillName: string): Promise<SkillReferenceSummary> {
  return (await dashboardSkillReferencesMany([skillName])).get(skillName) ?? { bots: [], packs: [] };
}

function dashboardControlJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(JSON.stringify(body));
}

/**
 * P1-11：控制类端点的跨站伪造门禁。返回 false 表示已经写完 403 响应，调用方直接
 * return。只作用于「有副作用且可被无 body 表单触发」的 POST：终端接管/释放、
 * 预览交互 unlock/activity/lock、话题定位。
 *
 * GET 不进门禁（读没有副作用，且壳/前端的状态轮询本身就是 GET）；Preview 自身的
 * 不透明来源请求走 preview 专用路径的路径内凭据，不经过这里。
 */
function enforceControlCsrf(
  req: IncomingMessage,
  res: ServerResponse,
  identity: DashboardRequestIdentity,
): boolean {
  if ((req.method ?? 'GET').toUpperCase() === 'GET') return true;
  const verdict = guardControlRequest({
    headers: req.headers,
    authSessionId: identity.authSessionId,
    tokens: controlCsrfTokens,
  });
  if (verdict.ok) return true;
  dashboardControlJson(res, verdict.status, { ok: false, error: verdict.error });
  return false;
}

function terminalControlAvailability(sessionId: string):
  | { ok: true }
  | { ok: false; status: number; error: string } {
  const row = aggregator.getSession(sessionId) as {
    status?: unknown;
    larkAppId?: unknown;
    webPort?: unknown;
    proxyPort?: unknown;
    riffAccessUrl?: unknown;
  } | undefined;
  if (!row || !aggregator.ownerOf(sessionId)) return { ok: false, status: 404, error: 'unknown_session' };
  if (row.status === 'closed') return { ok: false, status: 409, error: 'session_not_active' };
  if (typeof row.riffAccessUrl === 'string' && row.riffAccessUrl) {
    return { ok: false, status: 409, error: 'terminal_external_only' };
  }
  const owner = aggregator.ownerOf(sessionId);
  if (!owner || !registry.getByAppId(owner)) return { ok: false, status: 503, error: 'daemon_offline' };
  if (!aggregator.terminalProxyPortOf(sessionId) || typeof row.webPort !== 'number') {
    return { ok: false, status: 409, error: 'terminal_unavailable' };
  }
  return { ok: true };
}

/**
 * Read every currently-online daemon directly for the public dashboard
 * summary. The regular aggregator intentionally retains offline
 * rows for operator history, so using it here would make an offline bot's old
 * sessions or schedules look live. A failed or malformed daemon snapshot
 * rejects the whole projection instead of silently turning missing data into
 * zeroes.
 */
async function liveDashboardSummary(): Promise<ReturnType<typeof buildDashboardSummary>> {
  const daemons = registry.list();
  const configuredBots = loadBotConfigsAllowMissingDefault();
  const snapshots = await Promise.all(daemons.map(async daemon => {
    const [sessionsResponse, schedulesResponse] = await Promise.all([
      fetchDaemonIpc(daemon.ipcPort, '/api/sessions', {
        signal: AbortSignal.timeout(2_000),
      }),
      fetchDaemonIpc(daemon.ipcPort, '/api/schedules', {
        signal: AbortSignal.timeout(2_000),
      }),
    ]);
    if (!sessionsResponse.ok || !schedulesResponse.ok) {
      throw new Error('daemon_snapshot_http_error');
    }
    const [sessionsBody, schedulesBody] = await Promise.all([
      sessionsResponse.json() as Promise<{ sessions?: unknown }>,
      schedulesResponse.json() as Promise<{ schedules?: unknown }>,
    ]);
    return parseDashboardSummaryRows({
      sessions: sessionsBody.sessions,
      schedules: schedulesBody.schedules,
    });
  }));

  return buildDashboardSummary({
    generatedAt: new Date(),
    configuredBotAppIds: configuredBots.map(bot => bot.larkAppId),
    onlineBotAppIds: daemons.map(daemon => daemon.larkAppId),
    sessions: snapshots.flatMap(snapshot => snapshot.sessions),
    schedules: snapshots.flatMap(snapshot => snapshot.schedules),
  });
}

const dashboardSummaryEndpoint = createDashboardSummaryEndpoint({
  load: liveDashboardSummary,
  onError: error => {
    logger.warn(`[dashboard-summary] live snapshot unavailable: ${error instanceof Error ? error.message : String(error)}`);
  },
});

const companionApi = (() => {
  try {
    const secretFile = config.companion.secretFile;
  const appId = config.companion.botAppId;
  if (!secretFile && !appId) return null;
  if (!secretFile || !appId) throw new Error('companion_configuration_incomplete');
  const requireBoundBot = () => {
    const matches = readBotsJsonOrEmpty(BOTS_JSON_PATH).filter((entry) => entry?.larkAppId === appId);
    const bot = matches.length === 1 ? matches[0] : undefined;
    // Companion binding REQUIRES a credential-isolating oncall sandbox (the
    // companion's whole premise is running with the bot's masked transport
    // credential). scratch is write-integrity COW without a read/secret
    // boundary, so it is deliberately NOT accepted here — the CLI-side gate
    // (companion-startup-options) rejects it too; keep both gates identical.
    if (!bot || !(bot.sandbox === true || bot.sandbox === 'oncall') || (bot.cliId !== 'codex' && bot.cliId !== 'traex')) {
      throw new Error('companion_bound_bot_invalid');
    }
    return bot;
  };
  requireBoundBot();
  const readRuntime = (): CompanionRuntime => {
    const bound = requireBoundBot();
    return {
      provider: bound.cliId === 'traex' ? 'traecli' : 'codex',
      ...(typeof bound.model === 'string' && bound.model.trim() ? { model: bound.model.trim() } : {}),
      ...(typeof bound.reasoningEffort === 'string' && bound.reasoningEffort ? { reasoning: bound.reasoningEffort } : {}),
    };
  };
  return createCompanionApi({
    secret: loadCompanionSecret(secretFile),
    operations: {
      readRole: () => {
        requireBoundBot();
        return { ...withTeamRoleLock(appId, () => readTeamRoleForDisplay(appId)), revision: null };
      },
      writeRole: ({ role, injectMode }) => {
        requireBoundBot();
        const applied = updateTeamRole(appId, { role, injectMode })!;
        return { role: applied.role, injectMode: applied.injectMode, revision: null };
      },
      readRuntime,
      writeRuntime: async (runtime) => {
        requireBoundBot();
        const upstream = await proxyToDaemon(appId, '/api/bot-agent', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            cliId: runtime.provider === 'traecli' ? 'traex' : 'codex',
            model: runtime.model ?? '',
            reasoningEffort: runtime.reasoning ?? '',
          }),
        });
        if (!upstream.ok) throw new Error('companion_runtime_update_failed');
        const body = await upstream.json() as Record<string, unknown>;
        return {
          provider: body.cliId === 'traex' ? 'traecli' : 'codex',
          ...(typeof body.model === 'string' && body.model ? { model: body.model } : {}),
          ...(typeof body.reasoningEffort === 'string' && body.reasoningEffort ? { reasoning: body.reasoningEffort } : {}),
        };
      },
    },
    });
  } catch (error) {
    logger.warn(`[companion] disabled: ${error instanceof Error ? error.message : 'configuration_invalid'}`);
    return null;
  }
})();

const server = createServer(async (req, res) => {
  // 完整缓冲 JSON/文本响应的统一压缩兜底（静态资源在 sendStaticAsset 内自行处理并标记）。
  installBufferedCompression(req, res);
  try {
    if (earlyGuardPluginProxyRequest(req, res)) return;
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    // Loopback self-identification (no auth): echoes this process's nonce so the
    // post-bind shadow check (listen-with-probe verifyBound) can distinguish our
    // server from a process shadowing 127.0.0.1:port. Returns only the nonce.
    // FIRST, before anything that awaits: the check runs on a 10s budget while
    // the process is still booting, and every extra loop turn on this path is a
    // chance for startup work to land in between and push it past the deadline.
    if (url.pathname === '/__selfcheck') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(DASHBOARD_SELF_NONCE);
    }

    // Closed companion surface: it buffers bodies only for this exact prefix,
    // before the ordinary Dashboard auth/router touches the request stream.
    if (companionApi && await companionApi(req, res, url.search ? `${url.pathname}${url.search}` : url.pathname)) return;
    if (!companionApi && url.pathname.startsWith('/__companion/')) {
      return jsonRes(res, 404, { ok: false, error: 'companion_disabled' });
    }

    // Health probe (no auth) — for pm2
    if (url.pathname === '/__health') {
      return jsonRes(res, 200, { ok: true });
    }

    // Drain-aware readiness probe (no auth, minimal payload) — for load balancers / orchestrators
    if (await handleReplicaReadinessProbe(req, res, url, {
      probe: replicaReadinessProbe,
      jsonRes,
    })) {
      return;
    }

    // The random capability grants access only to its issued native form.
    if (await handleOncallSidebar(req, res, url, config.session.dataDir,
      appId => loadBotConfigsCached().find(bot => bot.larkAppId === appId)?.oncallGroup)) return;

    // Pinned xterm 5.5.0 browser bundle (the #1940 set) for pages rendered at
    // the Dashboard root — the v3 terminal replay iframe — instead of a public
    // CDN. Public library files, so no auth (same as the worker's copy under
    // `/s/<id>/`, which still reaches the worker through the front proxy).
    if (handleXtermVendorHttp(req, res, url.pathname, 'root', (err) => {
      logger.warn(`[dashboard] xterm vendor asset failed: ${err instanceof Error ? err.message : String(err)}`);
    })) return;

    // Desktop shell compatibility probe (read-only, no token required). Keep it
    // outside the browser auth gate so packaged desktop apps can decide whether
    // this runtime speaks their dashboard protocol before loading the SPA.
    if (req.method === 'GET' && url.pathname === '/__desktop/compat') {
      const activeToken = currentDashboardToken();
      const presentedToken = authedToken(req, url, activeToken);
      const boundMachineId = activeToken && presentedToken === activeToken
        ? readPlatformBinding()?.machineId
        : null;
      const compatMachineId = compatMachineIdForAuthenticatedRequest(
        presentedToken,
        activeToken,
        boundMachineId,
      );
      handleDesktopCompat(req, res, url, { machineId: compatMachineId ?? undefined });
      return;
    }

    // In primary multi-replica mode, lazily hydrate / revalidate an inbound H5
    // session cookie from the shared coordination store before identity checks.
    if (durableDashboardSessionSync) {
      await durableDashboardSessionSync.hydrateRequest(req);
    }

    // Configurable Feishu/Lark H5 passwordless entry and code exchange. It is
    // self-authenticating and must run before the ordinary Dashboard cookie
    // gate; no authorization code or session capability is ever put in a URL.
    if (await dashboardH5Auth.handle(req, res, url)) return;

    // Result entry URLs carry an owner-bound view token valid for the artifact
    // retention period. The token is distinct from every internal result id.
    // route owns its identity gate because it must be reachable before the
    // ordinary management-token gate, while still requiring the exact human
    // principal bound when the artifact was created.
    if (await handlePluginResultAccess(req, res, url, {
      store: pluginResultArtifacts,
      identity(req) {
        return resolvePluginResultViewerIdentity(
          dashboardRequestIdentity(req),
          dashboardH5Auth.resolve(req),
        );
      },
      loginUrl(returnTo) {
        const platformLogin = buildPlatformDashboardLoginUrl(returnTo);
        if (platformLogin) return platformLogin;
        if (!dashboardH5AuthConfig.enabled) return undefined;
        return `${dashboardH5AuthConfig.entryPath}?returnTo=${encodeURIComponent(returnTo)}`;
      },
    })) return;

    // Workflow sidebar (design 2026-11-03 §11): the `/workflow/<app>/<run>`
    // entry and its read-only data route own their D6 gate — admins see the
    // full run, current chat members a server-trimmed view, everyone else 403.
    // Mounted before the ordinary gate because the H5 session it accepts for
    // non-allowlisted members is invisible to every other route.
    if (await handleWorkflowSidebar(req, res, url, {
      runsDir: v3RunsDir(),
      identity: () => dashboardRequestIdentity(req),
      h5: () => dashboardH5Auth.resolve(req),
      h5Config: dashboardH5AuthConfig,
      platformLoginUrl: returnTo => buildPlatformDashboardLoginUrl(returnTo),
      membership: workflowSidebarMembership,
      askMembership: askWorkflowSidebarMembership,
      brand: appId => normalizeBrand(configuredBrands().get(appId)),
      botName: v3RunBotNameResolver(),
    })) return;

    // Session Web preview is an authenticated, same-origin reverse proxy to an
    // agent-registered literal loopback target. It owns its auth gate because
    // WebSocket upgrades do not pass through decideDashboardAuth; using one
    // manager for HTTP + WS keeps the cookie/ownership/SSRF contract identical.
    if (previewGuardPage.handle(req, res, url)) return;
    if (await sessionPreviewProxy.handleHttp(req, res, url)) return;

    // Web terminal reverse-proxy: `/s/<sessionId>/*` → the owning bot daemon's
    // terminal proxy. The central platform only tunnels the dashboard port, so
    // terminal links served under the machine subdomain
    // (`https://m-<id>.<host>/s/<sessionId>`) land here. The dashboard is the
    // aggregator process (it fronts many bot daemons, each with its own terminal
    // proxy on proxyBasePort+idx), so we resolve the session's owning daemon's
    // proxy port from the aggregator rows and forward there, streaming the
    // response straight back. Mounted before the dashboard auth gate because the
    // worker independently requires a view/write capability or authenticated
    // dashboard cookie before serving either HTTP or WebSocket terminal data.
    // Since P1-5 this hop is also LOAD-BEARING for revocation, not just
    // reachability: a signed view capability is checked here against live auth
    // sessions and countersigned for the worker, which refuses one that arrived
    // any other way. That is why the view-link API hands out a same-origin path
    // instead of the daemon/worker origin — this is the only door.
    if (await wecom.terminalHttp(req, res, url)) return;
    if (durableDashboardSessionSync) {
      const parsedTerm = parseTerminalFrontPath(url.pathname);
      const viewToken = parsedTerm ? url.searchParams.get('viewToken') : null;
      if (parsedTerm && viewToken) {
        const boundAuthSession = terminalViewCapabilityAuthSession(SECRET, parsedTerm.sessionId, viewToken);
        if (boundAuthSession) {
          await durableDashboardSessionSync.syncAuthSession(boundAuthSession);
        }
      }
    }
    if (terminalFrontProxy.handleHttp(req, res, url)) return;

    if (await pluginWebhookRoutes.handle(req, res, url)) {
      return;
    }

    if (await handlePlatformHostedEnrollmentRoute(req, res, url, {
      apply: request => botOnboarding.applyHostedEnrollment(request),
    })) {
      return;
    }

    if (await handleHostedLarkRoute(req, res, url, {
      getDaemon: appId => registry.getByAppId(appId),
      getBotConfig: appId => loadBotConfigs().find(bot => bot.larkAppId === appId),
      proxyToDaemon,
    })) {
      return;
    }

    if (await handleWebhookRoute(req, res, url, {
      proxyToDaemon,
      ...(triggerPeerRouter ? { peerRouter: triggerPeerRouter } : {}),
      createLifecycleGroup: createLifecycleGroupForWebhook,
      ...(durableWebhookIdempotency ? { durableIdempotency: durableWebhookIdempotency } : {}),
    })) {
      return;
    }

    // (The legacy bmx_session /team page + pairing-login were removed; the team
    // platform now lives entirely in the SPA dashboard under the token gate —
    // see handleFederationSpokeApi below.)

    // Federation HUB endpoints — cross-deployment, self-authed by invite code /
    // syncToken, so mounted before the token gate (like webhook/team routes).
    // createTeamGroup injected for the delegate-group path (hub→spoke 拉群).
    if (await handleFederationApi(req, res, url, { createTeamGroup, transferTeamGroupOwner, liveBots })) {
      return;
    }

    // Route B: daemon internal API (`/__daemon/*`) — HMAC + loopback,
    // mounted BEFORE the browser cookie/token gate because this protocol is
    // entirely self-contained (the daemon caller has the shared secret and
    // the signing-envelope already binds method/path/body to the timestamp).
    // Letting the auth gate touch these paths would be wrong: there is no
    // cookie or token to set/check; the gate would either 401 the daemon
    // (false negative) or grant cross-protocol access (false positive).
    if (await daemonInternalApi.handle(req, res, url)) {
      return;
    }

    // Internal signed single-hop peer trigger forwarding (`POST /__peer/trigger`).
    // Mounted before browser cookie/CSRF gates; fail-closed (404) unless
    // primary coordination and BOTMUX_PEER_FORWARD_SECRET are configured.
    if (await peerTriggerForwardHandler.handle(req, res, url)) {
      return;
    }

    // OAuth 回调接收页（/oauth/callback）— 也在 cookie/token gate 之前：飞书
    // authorize 跳回来的浏览器请求不带 dashboard token（redirect_uri 固定），
    // 挡在门外用户就只能回到人肉贴 URL 的旧流程。安全面：URL 里只有一次性
    // code + 随机 state；处理方仍要求 state 命中某个 daemon 进程的 pending
    // 表（5 分钟过期、一次即焚）并用 app_secret 换 token——本页面自身不持有
    // 任何敏感能力，等价于把「用户手工回贴」自动化。
    if (req.method === 'GET' && url.pathname === '/oauth/callback') {
      const page = (title: string, body: string, ok: boolean) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:90vh;background:#f5f6f8"><div style="text-align:center;padding:32px 40px;background:#fff;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,.08)"><div style="font-size:56px">${ok ? '✅' : '❌'}</div><h2 style="margin:12px 0 8px">${title}</h2><p style="color:#666;max-width:420px">${body}</p></div></body>`);
      };
      if (!url.searchParams.get('code') || !url.searchParams.get('state')) {
        page('回调参数缺失', '未收到授权码。请回到 Dashboard 重新发起授权。', false);
        return;
      }
      // state 只在生成链接的那个 daemon 进程内存里，逐个询问在线 daemon。
      let outcome: { ok: boolean; message: string; warning?: string } | null = null;
      for (const d of registry.list()) {
        try {
          const r = await fetchDaemonIpc(d.ipcPort, '/api/oauth-callback', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: url.toString() }),
          });
          const j: any = await r.json().catch(() => null);
          if (j?.matched) {
            outcome = { ok: !!j.ok, message: String(j.message ?? ''), ...(typeof j.warning === 'string' && j.warning ? { warning: j.warning } : {}) };
            break;
          }
        } catch { /* daemon offline mid-iteration — try the next */ }
      }
      if (!outcome) {
        page('授权未完成', '没有找到等待中的授权请求（可能已超时，链接有效期 5 分钟）。请回到 Dashboard 重新点击授权。', false);
        return;
      }
      page(
        outcome.ok ? '授权完成' : '授权失败',
        dashboardOAuthCallbackBody(outcome),
        outcome.ok,
      );
      return;
    }

    // CLI rotate (HMAC + loopback only) — for `botmux dashboard rotate`.
    // Publish the new token only after a durable write succeeds.
    if (req.method === 'POST' && url.pathname === '/__cli/rotate') {
      const gate = verifyCliRequest(req, url.pathname);
      if (!gate.ok) return jsonRes(res, gate.status, gate.body);
      const previousToken = currentDashboardToken();
      try {
        const token = rotatePersistedToken(TOKEN_PATH);
        // The previous link is dead once the write lands: drop terminal control
        // leases, re-lock preview interaction, and (P1-8) close every long-lived
        // connection the old link opened — otherwise the old management SSE
        // keeps streaming rows minted AFTER the rotation, including freshly
        // issued `riffAccessUrl` write credentials.
        // Ordered after the durable write so a failed rotation keeps both the
        // old token and its live grants intact.
        if (previousToken && previousToken !== token) {
          const prevAuthSessionId = legacyDashboardAuthSessionId(previousToken);
          let publishFailure: unknown;
          try {
            await durableDashboardSessionSync?.publishAuthSessionRevocation(prevAuthSessionId, 'logout');
          } catch (error) {
            publishFailure = error;
          }
          endDashboardAuthSession(prevAuthSessionId);
          if (publishFailure) {
            logger.warn(`[dashboard-session-sync] failed to persist token rotation revocation intent: ${publishFailure instanceof Error ? publishFailure.message : String(publishFailure)}`);
            return jsonRes(res, 503, { ok: false, error: 'revocation_sync_unavailable' });
          }
        }
        // P1-6: the same reasoning covers the workbench entry tickets sitting in
        // Feishu card history. They redeem into "whatever token is active now",
        // so without this a ticket leaked BEFORE the rotation would hand out the
        // freshly minted management cookie — rotation would protect nothing in
        // exactly the case it is used for. Ticket verification independently
        // requires the bound generation to still be current, so this call is the
        // cleanup (drop dead rows from the shared file), not the guarantee.
        revokeWorkbenchTicketsOutsideGeneration(workbenchTicketGeneration(token));
        return jsonRes(res, 200, dashboardUrlsFor(token));
      } catch (e) {
        logger.warn(`[dashboard] Failed to persist token to ${TOKEN_PATH}: ${(e as Error).message}`);
        return jsonRes(res, 500, describeDashboardTokenError('token_persist_failed', e, TOKEN_PATH));
      }
    }

    // CLI get-or-create URL (HMAC + loopback only). Existing links survive
    // untouched; the first caller atomically creates and persists a token.
    if (req.method === 'POST' && url.pathname === '/__cli/ensure') {
      const gate = verifyCliRequest(req, url.pathname);
      if (!gate.ok) return jsonRes(res, gate.status, gate.body);
      try {
        const token = loadOrCreatePersistedToken(TOKEN_PATH);
        return jsonRes(res, 200, dashboardUrlsFor(token));
      } catch (e) {
        logger.warn(`[dashboard] Failed to ensure token at ${TOKEN_PATH}: ${(e as Error).message}`);
        return jsonRes(res, 500, describeDashboardTokenError('token_persist_failed', e, TOKEN_PATH));
      }
    }

    // CLI read current URL (HMAC + loopback only) — for start/restart hints and
    // safe port discovery. This never mints a token.
    if (req.method === 'POST' && url.pathname === '/__cli/current') {
      const gate = verifyCliRequest(req, url.pathname);
      if (!gate.ok) return jsonRes(res, gate.status, gate.body);
      let token: string | null;
      try {
        token = loadPersistedToken(TOKEN_PATH);
      } catch (e) {
        logger.warn(`[dashboard] Failed to read token from ${TOKEN_PATH}: ${(e as Error).message}`);
        return jsonRes(res, 500, describeDashboardTokenError('token_unavailable', e, TOKEN_PATH));
      }
      if (!token) return jsonRes(res, 404, { error: 'no_active_token' });
      return jsonRes(res, 200, dashboardUrlsFor(token));
    }

    // CLI 通知绑定变化（HMAC + loopback）——`botmux bind` 写完绑定后捅一下，立即重连平台，
    // 无需重启 daemon，也不依赖 fs.watch。
    if (req.method === 'POST' && (url.pathname === '/__cli/reload-binding' || url.pathname === '/__cli/platform-rebind')) {
      const gate = verifyCliRequest(req, url.pathname);
      if (!gate.ok) return jsonRes(res, gate.status, gate.body);
      // The CLI already committed platform.json and possibly remoteAccess.
      // Reconcile only the added/changed/removed tunnels; siblings stay connected.
      invalidateGlobalConfigCache();
      startPlatformTunnelIfBound();
      await broadcastOpenApiTransportReload();
      return jsonRes(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/__cli/sync-api-tokens') {
      const gate = verifyCliRequest(req, url.pathname);
      if (!gate.ok) return jsonRes(res, gate.status, gate.body);
      if (durableApiTokenStore) {
        await durableApiTokenStore.pollNow();
      } else {
        for (const authSessionId of authSessionConnections.authSessionIds()) {
          const apiTokenId = parseApiTokenAuthSessionId(authSessionId);
          if (apiTokenId && !isApiTokenLive(apiTokenId, { tokensPath: API_TOKENS_PATH })) {
            endDashboardAuthSession(authSessionId);
          }
        }
      }
      return jsonRes(res, 200, { ok: true });
    }

    const apiTokenGate = durableApiTokenStore
      ? await resolveApiTokenRequestGateAsync({
          method: req.method ?? 'GET',
          pathname: url.pathname,
          authorizationHeader: req.headers.authorization,
          backend: durableApiTokenStore,
        })
      : resolveApiTokenRequestGate({
          method: req.method ?? 'GET',
          pathname: url.pathname,
          authorizationHeader: req.headers.authorization,
          tokensPath: API_TOKENS_PATH,
        });
    if (apiTokenGate.kind === 'deny503') {
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ ok: false, error: apiTokenGate.error }));
      return;
    }
    if (apiTokenGate.kind === 'deny401') {
      res.writeHead(401, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'www-authenticate': 'Bearer realm="botmux"',
      });
      res.end(JSON.stringify({ ok: false, error: apiTokenGate.error }));
      return;
    }
    if (apiTokenGate.kind === 'deny403') {
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({
        ok: false,
        error: apiTokenGate.error,
        ...(apiTokenGate.requiredScopes ? { requiredScopes: apiTokenGate.requiredScopes } : {}),
      }));
      return;
    }

    const isApiTokenRequest = apiTokenGate.kind === 'allow';
    const activeToken = currentDashboardToken();
    const localPeer = isApiTokenRequest ? false : dashboardLocalPeerRequestAllowed(req);
    const requestIdentity = isApiTokenRequest ? null : dashboardRequestIdentity(req, localPeer);
    const globalDashboardConfig = readGlobalConfig().dashboard;
    const publicReadOnly = globalDashboardConfig?.publicReadOnly
      ?? config.dashboard.publicReadOnly;
    // P1-7：门禁选择与身份判定同源。旧代码在这里另算一遍 `h5Identity`，于是
    // 「legacy owner + H5 cookie 并存」的浏览器被判成 workbench-only，管理读写
    // 全 401，连正确的 `?t=` 也被一起清掉（详见 request-identity.ts 顶注）。
    // Only the local legacy Dashboard cookie is management authority. Platform
    // identities — owner included — retain terminal/preview capability through
    // signed proxy grants, but cannot cross into host administration APIs.
    const gateResult = isApiTokenRequest
      ? {
          legacyAuthed: false,
          allowOwnerActor: apiTokenGate.allowOwnerActor,
          canManageHost: false,
          workbenchOnlyIdentity: false,
          decision: { kind: 'allow' as const },
        }
      : resolveDashboardRequestGate({
          method: req.method ?? 'GET',
          pathname: url.pathname,
          hasTokenParam: url.searchParams.has('t'),
          identity: requestIdentity,
          tokenFromRequest: authedToken(req, url, activeToken),
          activeToken,
          publicReadOnly,
          localPeer,
        });
    const { legacyAuthed, allowOwnerActor, canManageHost, workbenchOnlyIdentity, decision } = gateResult;
    // `authed` is the HOST MANAGEMENT capability: the local management cookie, or
    // a platform co-manager the platform granted `dashboard:manage`. It is still
    // NOT "any valid Workbench/platform identity" — H5 authentication cannot widen
    // it, and neither can a co-manager without that scope.
    //
    // Deliberately NOT the same thing as `legacyAuthed` any more. The three
    // capabilities that hand over the whole host — debug shell, write-link
    // (a stable token) and spawn-command (credential-bearing) — keep querying
    // `legacyAuthed` directly, so a co-manager can help maintain settings /
    // schedules / groups without being able to run arbitrary commands.
    const authed = canManageHost;
    const coManager = isDashboardCoManager(requestIdentity);
    // Broad platform-owner class (includes actorless machine grants): used
    // for owner-only prohibitions such as proxy-publish. The narrow
    // `coManager` above additionally requires an attributable person union and
    // gates the new append/read surface.
    const platformOwner = isPlatformDashboardOwner(requestIdentity);
    // The session board is the one surface where `!authed` must NOT mean
    // "anonymous". `/api/sessions` and `/events` are exactly the two paths
    // workbenchH5Capability grants as `workbench.view`, and the same identity
    // holds `preview.view`/`preview.operate`; reusing the anonymous projection
    // here deleted the `preview` descriptor those capabilities operate on, so
    // the mobile Workbench and the Dock showed 「无网页预览」 unconditionally.
    // The three-way audience keeps management/anonymous behavior byte-identical
    // and only restores display fields for an authenticated Workbench viewer —
    // the Riff sandbox bearer write URL stays stripped (see public-redact.ts).
    const sessionBoardAudience = sessionBoardAudienceFor({
      legacyAuthed,
      workbenchIdentity: workbenchOnlyIdentity,
    });

    // 决策看板事项链接的路径入口（飞书侧栏 AppLink 指向它）。只做跳转、不返回数据，所以放在
    // 401 之前：已登录 → SPA 的 #/board/...；未登录且配了 H5 免登 → 先走飞书免登再回到这里；
    // 其余交给 SPA 的登录层。用路径不用 #，是因为平台冷访问 SSO 只把 pathname+search 带进 next。
    const boardEntry = req.method === 'GET' || req.method === 'HEAD'
      ? decisionBoardEntryRedirect(url.pathname, {
        signedIn: decisionBoardAccess(requestIdentity, canManageHost),
        h5: dashboardH5AuthConfig,
      })
      : null;
    const historyEntry = (req.method === 'GET' || req.method === 'HEAD') && decision.kind !== 'allow+set-cookie'
      ? sessionHistoryRedirect(url.pathname)
      : undefined;
    const historyLogin = historyEntry && (!requestIdentity || requestIdentity.anonymous)
      ? buildPlatformDashboardLoginUrl(url.pathname)
      : undefined;
    const dashboardEntry = boardEntry ?? historyLogin ?? historyEntry;
    if (dashboardEntry) {
      res.writeHead(302, { location: dashboardEntry, 'cache-control': 'no-store' });
      res.end();
      return;
    }

    // Workflow orchestration refuses Feishu H5 免登 with its own code (design
    // 2026-11-03 workflow-dashboard-orchestration I5) instead of the generic 401.
    if (workflowInitiatorPreGateDenial(res, url.pathname, requestIdentity, canManageHost)) return;

    if (decision.kind === 'deny401') {
      if (req.method === 'POST' && url.pathname === '/api/trigger'
        && await rejectActorOnDeniedTrigger(req, res)) return;
      const loginUrl = buildPlatformDashboardLoginUrl();
      res.writeHead(401, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // A valid H5/platform Workbench identity is expected to be denied by
        // management-only endpoints such as /api/settings. Let the SPA tell
        // that narrow denial from an expired identity, otherwise its global
        // fetch wrapper covers a healthy Workbench with the login overlay.
        ...(workbenchOnlyIdentity ? { 'x-botmux-auth-scope': 'workbench' } : {}),
        ...(loginUrl ? { 'x-botmux-login-url': loginUrl } : {}),
      });
      res.end('<h1>Token expired</h1><p>Run <code>botmux dashboard</code> to get a fresh URL.</p>');
      return;
    }

    if (decision.kind === 'allow+set-cookie') {
      res.writeHead(302, {
        'set-cookie': buildSetCookie(decision.token),
        'location': decision.redirectTo,
      });
      res.end();
      return;
    }

    // 写接口的跨站门禁（cookie 是 Lax，跨站 POST 仍会带上）。放在鉴权判决之后、
    // 所有 /api/ 路由之前，对 /api/ 下的非读方法拦截。Bearer API Token 不走
    // 浏览器 cookie 机制，不受跨站 cookie CSRF 影响。
    if (!isApiTokenRequest && !sessionWriteOriginAllowed(req, url.pathname)) {
      return dashboardControlJson(res, 403, { ok: false, error: 'control_origin_forbidden' });
    }

    if (await handleDashboardApiTokensRoute(req, res, url, {
      legacyOwner: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
      csrfValid: () => Boolean(requestIdentity && enforceControlCsrf(req, res, requestIdentity)),
      backend: durableApiTokenStore,
      tokensPath: API_TOKENS_PATH,
      onRevoked: async (tokenId) => {
        const authSessionId = apiTokenAuthSessionId(tokenId);
        try {
          await durableDashboardSessionSync?.publishAuthSessionRevocation(authSessionId, 'logout');
        } catch (error) {
          logger.warn(`[dashboard-session-sync] failed to persist api-token revocation intent: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        } finally {
          endDashboardAuthSession(authSessionId);
        }
      },
    })) {
      return;
    }

    if (!isApiTokenRequest && await pluginServiceProxy.handle(req, res, url, { identity: requestIdentity, activeToken })) {
      return;
    }

    // P2-1：飞书卡片「打开工作台」按钮的短时票据兑换，紧挨上面的 ?t= set-cookie
    // 流程——语义同款：验票通过就种同一个 legacy cookie，再 302 进工作台。票据由
    // /dashboard 卡片构建时现 mint（TTL 30 分钟、可多端重复打开，落盘只存 hash，
    // 见 dashboard/workbench-ticket.ts），长期管理 token 从此不再写进持久化卡片；
    // 无效/过期回一个无凭据中文提示页。该 GET 在 decideDashboardAuth 里与静态壳
    // 同级放行（票据本身就是凭证），其余方法不豁免。P1-10：正因为它在 auth gate
    // 之前放行，端点自带每 IP + 全局限流，IP 口径与 H5 兑换口共用同一份可信代理
    // 配置——否则两个公开面对同一个 `x-forwarded-for` 会得出不同结论。
    if (handleWorkbenchTicketRedemption(req, res, url, {
      activeToken: () => activeToken,
      trustedProxyHops: dashboardH5AuthConfig.trustedProxyHops,
    })) {
      return;
    }

    if (url.pathname === '/api/workflows' || url.pathname.startsWith('/api/workflows/')) {
      return jsonRes(res, 410, {
        ok: false,
        error: 'legacy_workflow_retired',
        message: 'v2 workflow dashboard APIs are retired; use /api/v3/runs for v3 run visibility',
      });
    }

    // Authenticated, non-secret metadata used only to build Feishu appCenter
    // and >=350px sidebar AppLinks. App secret and allowlist never cross this
    // projection; the route is intentionally absent from public-read allowlists.
    if (req.method === 'GET' && url.pathname === '/api/workbench/h5-context') {
      return jsonRes(res, 200, {
        ok: true,
        h5: {
          enabled: dashboardH5AuthConfig.enabled,
          appId: dashboardH5AuthConfig.appId,
          brand: dashboardH5AuthConfig.brand,
          entryPath: dashboardH5AuthConfig.entryPath,
        },
      });
    }

    // P1-4：最小操作能力集投影。前端只据此渲染操作入口（定位 / 接管输入 / 开启
    // 交互），投影函数复算的是本文件三条真实路由的同一套门禁（路由级 auth 决策 +
    // terminalCapability/previewCapability 角色检查），见 auth.ts 的函数注释。
    // 匿名请求到不了这里（该路径不在 publicReadOnly 白名单，decideDashboardAuth
    // 已 401）；前端把任何非 200/缺字段一律回落为全 false。注意 canControl 只描述
    // 无显式 token 的默认能力——显式 write token 走终端前置代理的独立授权（P1-6），
    // 与本投影无关。
    if (req.method === 'GET' && url.pathname === '/api/workbench/capabilities') {
      return jsonRes(res, 200, {
        ok: true,
        capabilities: { ...projectWorkbenchOperationCapabilities(requestIdentity),
          ...(allowOwnerActor || coManager ? { canAppendPrivateHistory: true } : {}),
          ...(requestIdentity?.kind === 'feishu-h5' && requestIdentity.principalUnionId ? { canRequestGuidance: true } : {}),
        },
      });
    }

    // owner 在工作台内自取常驻链接（`<base>/workbench?t=<当前活跃 token>`）。
    // 只有本机完整管理身份能取：上面的门禁已经把 workbench-only / 平台角色 /
    // 匿名 deny401，处理器再自己判一次 kind === 'legacy-dashboard'（两层独立，
    // 见 dashboard/standing-link.ts 顶注）。同源校验 + no-store + 每次落一条
    // `auth.standing_link_issued` 审计；token 现读落盘的活跃值，所以
    // `dashboard rotate` 之后这里自然发新链接。
    if (handleWorkbenchStandingLink(req, res, url, {
      identity: requestIdentity,
      activeToken: () => activeToken,
      standingLinkUrl: token => workbenchEntryUrl(dashboardUrlsFor(token).url),
      audit: dashboardControlAudit,
    })) {
      return;
    }

    if (await wecom.handleSessionApi(req, res, url, {
      hostAdmin: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
      csrfValid: () => Boolean(requestIdentity && enforceControlCsrf(req, res, requestIdentity)),
      readBody: async () => await readJsonBody(req) as Record<string, unknown>,
    })) return;
    // Server-authoritative terminal control lease. The API returns only mode
    // and timestamps; its signed read/write grant stays inside the central
    // proxy and is never placed in a URL or response body.
    //
    // The dispatch itself lives in dashboard/terminal-control-route.ts — the ONE
    // implementation that the acceptance scripts drive as well. It used to be
    // inlined here, and the copy in the scripts drifted: they read the `?expect=`
    // compare-and-swap condition while this one did not, so conditional release
    // never actually applied in production.
    const terminalControlMatch = matchTerminalControlRoute(url.pathname);
    if (terminalControlMatch) {
      if (!requestIdentity) {
        return dashboardControlJson(res, 401, { ok: false, error: 'authentication_required' });
      }
      if (!enforceControlCsrf(req, res, requestIdentity)) return;
      if (!terminalControlMatch.ok) {
        return dashboardControlJson(res, 400, { ok: false, error: terminalControlMatch.error });
      }
      const sessionId = terminalControlMatch.sessionId;
      const nativeTarget = url.searchParams.get('target') === 'native';
      const nativeRow = aggregator.getSession(sessionId)?.nativeSessionWeb === true;
      if (nativeTarget || nativeRow) {
        if (req.method !== 'POST' || terminalControlMatch.action !== 'takeover') {
          return dashboardControlJson(res, 409, { ok: false, error: 'terminal_external_only' });
        }
        if (requestIdentity.terminalCapability === 'readonly') {
          return dashboardControlJson(res, 403, { ok: false, error: 'terminal_operation_forbidden' });
        }
        const owner = aggregator.ownerOf(sessionId);
        if (!owner) return dashboardControlJson(res, 404, { ok: false, error: 'unknown_session' });
        const upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sessionId)}/write-link?target=native`, { method: 'GET' });
        return dashboardControlJson(res, upstream.status, await upstream.json());
      }
      const availability = terminalControlAvailability(sessionId);
      if (!availability.ok) {
        return dashboardControlJson(res, availability.status, { ok: false, error: availability.error });
      }
      const answer = resolveTerminalControlAction({
        method: req.method ?? 'GET',
        action: terminalControlMatch.action,
        sessionId,
        search: url.searchParams,
        identity: requestIdentity,
        control: terminalControl,
      });
      return dashboardControlJson(res, answer.status, answer.body);
    }

    // Preview interaction is separately scoped per authenticated browser
    // session. Default is always the visibly labelled preview overlay; unlock
    // and activity are explicit, and the server hard-relocks after 15m idle.
    const controlMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/preview-interaction(?:\/(unlock|activity|lock))?$/);
    if (controlMatch) {
      if (!requestIdentity) {
        return dashboardControlJson(res, 401, { ok: false, error: 'authentication_required' });
      }
      if (!enforceControlCsrf(req, res, requestIdentity)) return;
      let sessionId: string;
      try { sessionId = decodeURIComponent(controlMatch[1]); }
      catch { return dashboardControlJson(res, 400, { ok: false, error: 'invalid_session_id' }); }
      const resolution = resolveDashboardSessionPreview(sessionId);
      if (!resolution.ok) {
        return dashboardControlJson(res, resolution.status, { ok: false, error: resolution.error });
      }
      const action = controlMatch[2];
      if (req.method === 'GET' && !action) {
        return dashboardControlJson(res, 200, { ok: true, ...previewInteraction.state(requestIdentity, sessionId) });
      }
      // 唯一权威的角色门禁。guard 壳与工作台是否渲染解锁按钮，走的是同一个
      // previewInteractionWriteAllowed（经 canInteract 投影），所以「按能力隐藏
      // 按钮」永远只是把一次必然 403 的点击省掉，不会替代这里的检查。
      if (!previewInteractionWriteAllowed(requestIdentity)) {
        return dashboardControlJson(res, 403, { ok: false, error: 'preview_operation_forbidden' });
      }
      if (req.method === 'POST' && action === 'unlock') {
        return dashboardControlJson(res, 200, { ok: true, ...previewInteraction.unlock(requestIdentity, sessionId) });
      }
      if (req.method === 'POST' && action === 'activity') {
        return dashboardControlJson(res, 200, { ok: true, ...previewInteraction.activity(requestIdentity, sessionId) });
      }
      if (req.method === 'POST' && action === 'lock') {
        return dashboardControlJson(res, 200, { ok: true, ...previewInteraction.lock(requestIdentity, sessionId) });
      }
      return dashboardControlJson(res, 405, { ok: false, error: 'method_not_allowed' });
    }

    if (await handleUsageAnalyticsApi(req, res, url, { canManageHost: authed, query: queryDashboardUsage })) return;
    if (await handleSubstituteRoutesApi(req, res, url, {
      isHostOwner: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
      dataDir: config.session.dataDir,
      findBot: appId => loadBotConfigsCached().find(bot => bot.larkAppId === appId && canUseSubstituteRouteBot(bot)),
    })) return;

    if (url.pathname.startsWith('/api/feedback/analytics/')) {
      await handleFeedbackAnalyticsApi(req, res, url, { service: (await getFeedbackStorage(config.session.dataDir)).analytics });
      return;
    }
    // WeCom onboarding jobs share the `/api/bot-onboarding/` prefix but live in
    // their own `wecom-` namespace (`wecom-jobs`, `wecom-<uuid>[/action]`;
    // Feishu job ids are `bot_*` / `botperm_*`). Only that namespace requires
    // an identified manager plus the control CSRF token. Feishu onboarding
    // routes keep the original gate (global auth + sessionWriteOriginAllowed):
    // SPA tabs opened before an upgrade and the permission-recovery helpers do
    // not send `x-botmux-csrf`. WeCom `start` is a body-selected platform on
    // the shared route; its own branch below enforces the same CSRF check.
    if (wecom.isOnboardingPath(url.pathname)) {
      if (!authed || !requestIdentity) return jsonRes(res, 403, { error: 'onboarding_management_required' });
      if (!enforceControlCsrf(req, res, requestIdentity)) return;
      const handled = await wecom.handleOnboardingApi(req, res, url, {
        actor: requestIdentity,
        hostAdmin: legacyAuthed && requestIdentity.kind === 'legacy-dashboard',
        csrfValid: () => true,
      });
      if (handled) return;
    }
    if (url.pathname.startsWith('/api/wecom/')) {
      const hostAdmin = legacyAuthed && requestIdentity?.kind === 'legacy-dashboard';
      if (hostAdmin && req.method !== 'GET' && !enforceControlCsrf(req, res, requestIdentity!)) return;
      await wecom.handleConnectionsApi(req, res, url, {
        hostAdmin, csrfValid: hostAdmin, readBody: async maxBytes => await readJsonBody(req, maxBytes) as Record<string, unknown>,
      });
      return;
    }
    if (url.pathname.startsWith('/api/feedback/storage')) {
      if (!legacyAuthed || requestIdentity?.kind !== 'legacy-dashboard') return jsonRes(res, 403, { error: 'feedback_storage_admin_required' });
      if (req.method !== 'GET' && !enforceControlCsrf(req, res, requestIdentity)) return;
      await handleFeedbackStorageApi(req, res, url, { dataDir: config.session.dataDir, isHostAdmin: true, csrfValid: true });
      return;
    }
    if (url.pathname === '/api/bytedcli-daily' || url.pathname.startsWith('/api/bytedcli-daily/')) {
      const hostAdmin = legacyAuthed && requestIdentity?.kind === 'legacy-dashboard';
      jsonRes(res, hostAdmin ? 410 : 403, {error: hostAdmin ? 'bytedcli_daily_retired' : 'bytedcli_report_admin_required'});
      return;
    }
    if (url.pathname.startsWith('/api/bytedcli-failure-reports/')) {
      const hostAdmin = legacyAuthed && requestIdentity?.kind === 'legacy-dashboard';
      if (hostAdmin && !enforceControlCsrf(req, res, requestIdentity!)) return;
      await handleBytedcliFailureReportsApi(req, res, url, {hostAdmin, csrfValid: hostAdmin, dataDir: config.session.dataDir, readBody: readJsonBody});
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/bytedcli-audit') {
      handleBytedcliAuditApi(res, url, config.session.dataDir, legacyAuthed && requestIdentity?.kind === 'legacy-dashboard');
      return;
    }
    if(url.pathname==='/api/bytedcli-config'||url.pathname.startsWith('/api/bytedcli-config/')) {
      const hostAdmin=legacyAuthed&&requestIdentity?.kind==='legacy-dashboard';
      if(hostAdmin&&req.method!=='GET'&&!enforceControlCsrf(req,res,requestIdentity!))return;
      await handleBytedcliConfigApi(req,res,url,{hostAdmin,csrfValid:hostAdmin,readBody:readJsonBody});return;
    }
    if (url.pathname.startsWith('/api/feedback/extensions')) {
      if (!authed || !requestIdentity) return jsonRes(res, 403, { error: 'feedback_extension_forbidden' });
      if (req.method !== 'GET' && !enforceControlCsrf(req, res, requestIdentity)) return;
      await handleFeedbackExtensionApi(req, res, url, {
        dataDir: config.session.dataDir, hostAdmin: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
        manager: authed, csrf: true,
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/__dev/reload') {
      if (!dashboardDevReloadEnabled()) return jsonRes(res, 404, { error: 'dev_reload_disabled' });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      let last = dashboardDevReloadVersion();
      res.write(`event: ready\ndata: ${JSON.stringify({ version: last })}\n\n`);
      const timer = setInterval(() => {
        const next = dashboardDevReloadVersion();
        if (!next || next === last) return;
        last = next;
        res.write(`event: reload\ndata: ${JSON.stringify({ version: next })}\n\n`);
      }, 500);
      req.on('close', () => clearInterval(timer));
      return;
    }

    if (url.pathname === '/api/plugins/market' || [
      '/api/plugins/market/refresh', '/api/plugins/market/prepare',
      '/api/plugins/market/install', '/api/plugins/market/uninstall',
    ].includes(url.pathname)) {
      if (!legacyAuthed || !requestIdentity) return jsonRes(res, 403, { ok: false, error: '仅本机管理身份可以安装和移除插件' });
      if (req.method === 'GET' && url.pathname === '/api/plugins/market') {
        return jsonRes(res, 200, await pluginMarket.catalog());
      }
      if (req.method !== 'POST') return jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
      if (!enforceControlCsrf(req, res, requestIdentity)) return;
      try {
        const body = await readJsonBody(req, 32 * 1024) as Record<string, unknown> | null;
        if (!body || typeof body !== 'object') return jsonRes(res, 400, { ok: false, error: 'bad_json' });
        const freshIdentity = dashboardRequestIdentity(req);
        if (!freshIdentity || freshIdentity.authSessionId !== requestIdentity.authSessionId
          || !guardControlRequest({ headers: req.headers, authSessionId: freshIdentity.authSessionId, tokens: controlCsrfTokens }).ok) {
          return jsonRes(res, 403, { ok: false, error: '插件操作授权已失效，请重新打开页面' });
        }
        const authorityDigest = createHash('sha256').update(currentDashboardToken() || '').digest('hex');
        if (url.pathname === '/api/plugins/market/refresh') return jsonRes(res, 200, await pluginMarket.catalog(true));
        if (url.pathname === '/api/plugins/market/prepare') {
          if (body.checkInstalled === true) {
            const result = await pluginMarket.prepare(body.id, requestIdentity.authSessionId, true);
            return jsonRes(res, 200, 'currentVersion' in result ? result : { plan: result });
          }
          return jsonRes(res, 200, { plan: await pluginMarket.prepare(body.id, requestIdentity.authSessionId) });
        }
        if (url.pathname === '/api/plugins/market/install') {
          return jsonRes(res, 200, { ok: true, result: await pluginMarket.install(body.nonce, body.confirm, requestIdentity.authSessionId, authorityDigest) });
        }
        if (url.pathname === '/api/plugins/market/uninstall') {
          await pluginMarket.uninstall(body, authorityDigest);
          return jsonRes(res, 200, { ok: true });
        }
        return jsonRes(res, 404, { ok: false, error: 'not_found' });
      } catch (error) {
        if (error instanceof DashboardJsonBodyTooLargeError) {
          return jsonRes(res, 413, { ok: false, error: 'body_too_large' });
        }
        return jsonRes(res, error instanceof PluginMarketError ? error.status : 502, {
          ok: false, error: error instanceof PluginMarketError ? error.message : '操作未完成，请刷新已安装列表核对，并检查网络、依赖或后台服务状态',
        });
      }
    }

    if ((url.pathname === '/api/plugins' || url.pathname.startsWith('/api/plugins/'))
      && await handlePluginManagementApi(req, res, url, legacyAuthed)) {
      return;
    }

    // 宿主网页终端（owner-only）：HTTP 路由挂在 auth gate 之后 → 已确保是管理 token，
    // 这里再收窄到本机 legacy 管理身份。会 spawn 进程的 POST（新建/关闭）另过控制类
    // CSRF 门禁。WS 升级 /host-terminal/<id>/ws 在下方 server.on('upgrade') 里由 manager
    // 自行校验 cookie + 身份（upgrade 不经这段 gate）。
    if (url.pathname === '/api/host-terminal' || url.pathname.startsWith('/api/host-terminal/')) {
      // H5 sessions are scoped to Dashboard/workbench control. They never
      // inherit the legacy owner's unrestricted host shell.
      if (!legacyAuthed || !requestIdentity) return jsonRes(res, 403, { ok: false, error: 'legacy_owner_required' });
      if (!enforceControlCsrf(req, res, requestIdentity)) return;
      if (hostTerminalManager.handleHttp(req, res, url)) return;
    }

    if (await handlePluginDashboardSummaryApi(req, res, url, requestIdentity, {
      load: () => listPluginDashboardSummaries({
        resolveTarget: pluginId => resolveRunningPluginServiceTarget(pluginId, {
          forbiddenPorts: pluginProxyForbiddenPorts,
        }),
      }),
    })) return;

    if (req.method === 'GET' && url.pathname === '/api/plugins/dashboard') {
      return jsonRes(res, 200, { plugins: listDashboardPluginEntries() });
    }

    if (req.method === 'GET' && url.pathname.startsWith('/plugins/')) {
      if (servePluginStatic(res, url.pathname)) return;
      res.writeHead(404); res.end(); return;
    }

    // Fragment-free entry points. The card's terminal AppLink works with a plain
    // `/s/<id>?token=` URL; ours carried `#/agent-workbench`, and a fragment is
    // the one structural difference between the two. Clients that re-encode or
    // truncate an AppLink's `url` lose it and land on the Dashboard home, so
    // offer a path that survives regardless. These are direct entries, so the
    // target hash carries the immersive (chrome-less) marker — the sidebar's
    // own `#/agent-workbench` keeps the normal shell (core/workbench-shell.ts).
    if ((req.method === 'GET' || req.method === 'HEAD')
      && (url.pathname === '/workbench' || url.pathname === '/workbench/dock')) {
      const target = url.pathname === '/workbench/dock' ? WORKBENCH_DOCK_IMMERSIVE_HASH : WORKBENCH_IMMERSIVE_HASH;
      const token = url.searchParams.get('t');
      const query = token ? `?t=${encodeURIComponent(token)}` : '';
      res.writeHead(302, { location: `/${query}${target}`, 'cache-control': 'no-store' });
      res.end();
      return;
    }

    // Self-service diagnostics for the same phone that cannot render the
    // Workbench terminal. Desktop browsers and Chromium's mobile emulation both
    // succeed, so the failing device has to report its own conditions: which
    // build it cached, whether its cookie rides along, whether the terminal's
    // HTTP and WebSocket hops are reachable from its network. Zero external
    // resources and no SPA bundle — it must open precisely when the SPA cannot,
    // which is also why it is allow-listed beside the static shell in
    // `decideDashboardAuth`. It probes only the visitor's own reachability and
    // echoes no token or secret.
    if (handleWorkbenchDoctor(req, res, url)) return;

    // Installable Workbench: Feishu has no way to pin a custom app into its
    // mobile tab bar, so the closest thing to a permanent entry is the phone's
    // own home screen. A manifest makes "add to home screen" launch straight
    // into the session list, standalone and chrome-less.
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/workbench.webmanifest') {
      const manifest = {
        name: 'Botmux Workbench',
        short_name: 'Workbench',
        start_url: '/#/agent-workbench',
        scope: '/',
        display: 'standalone',
        orientation: 'any',
        background_color: '#080b10',
        theme_color: '#080b10',
        icons: [
          { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
          { src: '/favicon.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        ],
      };
      res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache' });
      res.end(JSON.stringify(manifest));
      return;
    }

    // ─── Static frontend (index.html + /assets/* + root icons) ───
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      (
        url.pathname === '/' ||
        url.pathname === '/favicon.ico' ||
        url.pathname === '/favicon.png' ||
        url.pathname === '/apple-touch-icon.png' ||
        url.pathname.startsWith('/assets/')
      )
    ) {
      // Map /assets/foo.js → WEB_DIR/foo.js; /favicon.ico is an alias for the PNG favicon.
      const lookupPath = url.pathname.startsWith('/assets/')
        ? '/' + url.pathname.slice(8)
        : url.pathname === '/favicon.ico'
          ? '/favicon.png'
        : url.pathname;
      if (serveStatic(req, res, lookupPath, {
        // P1-11：只给已认证身份签票据；匿名 public-read 壳不含票据，控制类端点
        // 对它本来就 401/403。
        injectHtml: requestIdentity
          ? html => injectControlCsrfMeta(html, controlCsrfTokens.mint(requestIdentity.authSessionId))
          : undefined,
      })) return;
      if (serveMissingDashboardChunk(req, res, lookupPath)) return;
    }

    // ─── Public API (cookie/token already validated above) ──────────────────

    if (req.method === 'GET' && url.pathname === '/api/dashboard/v1/summary') {
      const result = await dashboardSummaryEndpoint.get({ authenticated: authed || isApiTokenRequest });
      for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
      return jsonRes(res, result.status, result.body);
    }

    if (await handleResourceMonitorApi(req, res, url, resourceMonitor, () => registry.list())) {
      return;
    }

    if (await handleReplicaPoolApi(req, res, url, {
      coordinationMode: dashboardCoordinationRuntime?.mode ?? 'disabled',
      localReplicaId: replicaPoolConfig.replicaId,
      ...(replicaPoolRegistry ? { registry: replicaPoolRegistry } : {}),
      localFallback: {
        localReplicaId: replicaPoolConfig.replicaId,
        // Lazy: constructing these route deps happens for every request before
        // route matching; the git describe derivation must only run when the
        // replica/cluster fallback snapshot is actually built.
        versionTag: () => readBotmuxVersion(),
        startedAt: dashboardStartedAt,
        listLocalBots: () => {
          const rows = aggregator.getSessions();
          return registry.list().map(daemon => {
            const botRows = rows.filter(r => r.larkAppId === daemon.larkAppId && r.status !== 'closed');
            const activeTurns = botRows.filter(r => r.status === 'working' || r.status === 'starting').length;
            return {
              larkAppId: daemon.larkAppId,
              activeSessions: botRows.length,
              activeTurns,
            };
          });
        },
        sampleHostMetrics: () => {
          const host = resourceMonitor.current().host;
          if (!host) return {};
          return {
            cpuPercent: host.cpuPct,
            memoryUsedBytes: Math.max(0, host.memTotalBytes - host.memAvailableBytes),
            memoryLimitBytes: host.memTotalBytes,
          };
        },
      },
      isAdminAuthorized: () => Boolean(requestIdentity?.canManageHost),
      enforceControlCsrf: (r, s) => Boolean(requestIdentity && enforceControlCsrf(r, s, requestIdentity)),
      resolveActor: () => requestIdentity?.userId ?? (legacyAuthed ? 'legacy-admin' : undefined),
      readJsonBody,
      isBodyTooLarge: error => error instanceof DashboardJsonBodyTooLargeError,
      jsonRes,
      onWarn: message => logger.warn(`[replica-pool] ${message}`),
    })) {
      if (req.method === 'POST') {
        replicaReadinessProbe.invalidate();
        triggerPeerRouter?.invalidate();
      }
      return;
    }

    if (await handleClusterObservabilityApi(req, res, url, {
      coordinationMode: dashboardCoordinationRuntime?.mode ?? 'disabled',
      localReplicaId: replicaPoolConfig.replicaId,
      sessionCapacityLimit: sessionRetentionConfig.capacityLimit,
      ...(dashboardCoordinationRuntime?.mode === 'primary'
        ? { store: dashboardCoordinationRuntime.store }
        : {}),
      localFallback: {
        localReplicaId: replicaPoolConfig.replicaId,
        // Lazy: constructing these route deps happens for every request before
        // route matching; the git describe derivation must only run when the
        // replica/cluster fallback snapshot is actually built.
        versionTag: () => readBotmuxVersion(),
        startedAt: dashboardStartedAt,
        listLocalBots: () => {
          const rows = aggregator.getSessions();
          return registry.list().map(daemon => {
            const botRows = rows.filter(r => r.larkAppId === daemon.larkAppId && r.status !== 'closed');
            const activeTurns = botRows.filter(r => r.status === 'working' || r.status === 'starting').length;
            return {
              larkAppId: daemon.larkAppId,
              activeSessions: botRows.length,
              activeTurns,
            };
          });
        },
        listLocalSessions: () => aggregator.getSessions().map(row => ({
          larkAppId: row.larkAppId,
          status: typeof row.status === 'string' ? row.status : undefined,
        })),
        sampleHostMetrics: () => {
          const host = resourceMonitor.current().host;
          if (!host) return {};
          return {
            cpuPercent: host.cpuPct,
            memoryUsedBytes: Math.max(0, host.memTotalBytes - host.memAvailableBytes),
            memoryLimitBytes: host.memTotalBytes,
          };
        },
      },
      isAuthorized: () => authed,
      jsonRes,
      onWarn: message => logger.warn(`[cluster-observability] ${message}`),
    })) {
      return;
    }

    if (await handleCognitionObservabilityApi(req, res, url, {
      isAuthorized: () => authed,
      resolveTarget: pluginId => resolveRunningPluginServiceTarget(pluginId, {
        readToken: readPluginCognitionTelemetryToken,
        forbiddenPorts: pluginProxyForbiddenPorts,
      }),
      jsonRes,
      onWarn: message => logger.warn(`[cognition-observability] ${message}`),
    })) {
      return;
    }

    if (await handleSessionPromptInjectionBulkRoute(req, res, url, {
      allowed: () => legacyAuthed && requestIdentity !== null && (req.method === 'GET' || guardControlRequest({
        headers: req.headers, authSessionId: requestIdentity.authSessionId, tokens: controlCsrfTokens,
      }).ok),
      bots: () => loadBotConfigs().map(bot => bot.larkAppId),
      resolveScope: async body => {
        // Bot and Agent updates require their saved configuration snapshot.
        let agents: AgentProfilesDoc | null = null;
        try { agents = await readAgentProfiles(defaultAgentProfilesPath()); } catch { agents = null; }
        return resolveSessionPromptScope(body, loadBotConfigs(), agents);
      },
      readBody: readJsonBody,
      proxy: proxyToDaemon,
      respond: jsonRes,
    })) return;

    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      const includeTaskStatus = includesSessionTaskStatus(url.searchParams);
      let refreshedAppIds: Set<string> | undefined;
      // Per-app sessionIds covered by this round's successful snapshots.
      // hydrateSessions only upserts, so a successful but empty/partial
      // snapshot leaves older cached rows in the aggregator; those uncovered
      // rows are not confirmed by the refresh and must stay marked stale.
      let freshSessionIdsByApp: Map<string, Set<string>> | undefined;
      if (coordinationModeIsPrimary()) {
        const refreshed = await reconcileAllDaemonSessions(registry.list(), aggregator, 2_500);
        if (!refreshed) {
          return jsonRes(res, 503, { ok: false, error: 'daemon_session_snapshot_unavailable' });
        }
        // A daemon can also disappear from the registry while its cached rows remain.
        refreshedAppIds = new Set(refreshed.map(({ daemon }) => daemon.larkAppId));
        freshSessionIdsByApp = new Map(refreshed.map(({ daemon, rows }) => [
          daemon.larkAppId,
          new Set(rows.map(row => String((row as { sessionId?: unknown }).sessionId ?? ''))),
        ]));
        for (const { daemon, rows } of refreshed) {
          for (const row of rows) sessionPresentation.schedule(daemon.larkAppId, row);
        }
      }
      // SessionRow.botName is a snapshot (closed rows keep whatever name the
      // bot had back then; early rows even hold the raw appId). Display always
      // re-resolves by larkAppId; the stored row is left untouched.
      const nameOf = dashboardBotNameLookup();
      groupsMatrixSnapshot.warm();
      const groupPresentation = groupsMatrixSnapshot.peekPresentation();
      // Private providers enter the list only after host-admin authentication,
      // before sorting, search and pagination (including totals/cursors).
      const hostAdmin = legacyAuthed && requestIdentity?.kind === 'legacy-dashboard';
      // The board tells the host admin whether WeCom connections exist, so the browser only
      // asks /api/wecom/* when there is something to show. Without connections there are no
      // WeCom sessions to read and both provider fields are omitted: a Feishu-only deployment
      // gets exactly the pre-WeCom body.
      const wecomConnections = hostAdmin ? wecom.connectionCount() : 0;
      // Migration presence is host-admin-only, just like the retired private
      // provider roster. The detector lists/lstats only; it never opens config
      // text or secrets. `unknown` must not turn a damaged old host into Lark.
      const dingtalkLegacyMigration = hostAdmin ? detectLegacyDingtalkConfig() : 'absent';
      const privateSnapshot = wecomConnections > 0 ? await wecom.sessionSnapshot() : { sessions: [], complete: false };
      const merged = wecom.mergeSessionSnapshot<Record<string, unknown> & { sessionId: string }>(aggregator.getSessions(), hostAdmin, privateSnapshot);
      const providerFields = {
        ...(merged.wecomSessionIds ? { wecomSessionIds: merged.wecomSessionIds } : {}),
        ...(wecomConnections > 0 ? { wecomConnectionCount: wecomConnections } : {}),
        ...(dingtalkLegacyMigration !== 'absent' ? { dingtalkLegacyMigration } : {}),
      };
      const rows=merged.sessions;
      // Opt-in compact projection / status-bot filtering / activity-ranked
      // limit. Absent parameters leave `rows` and every downstream step on
      // the legacy path unchanged.
      let sessionListQuery: SessionListQuery;
      type SessionListPage = ReturnType<typeof selectSessionPage<(typeof rows)[number]>> & {
        contentMatches?: ContentMatch[];
      };
      let page: SessionListPage;
      try {
        sessionListQuery = parseSessionListQuery(url.searchParams);
        if (sessionListQuery.limit !== null && url.searchParams.get('cursor') !== null) {
          throw new Error('limit_cursor_incompatible');
        }
        const scopedRows = filterSessionRows(rows, sessionListQuery);
        page = selectSessionPage(scopedRows, url.searchParams, {
          includePrivateTitles: sessionBoardAudience === 'management' || sessionBoardAudience === 'workbench',
          searchText: row => [
            typeof row.larkAppId === 'string' ? nameOf(row.larkAppId) : undefined,
            typeof row.chatId === 'string' ? groupPresentation.get(row.chatId)?.name : undefined,
          ],
          // Top-N ranking must see the complete matching closed set, not the
          // legacy 50-row keyset page. Explicit cursors are rejected above so
          // the two ordering contracts cannot silently skip rows.
          closedPageSize: sessionListQuery.limit === null ? undefined : Number.POSITIVE_INFINITY,
        });
        if (url.searchParams.get('view') === 'content') {
          page = await sessionContentSearch(url.searchParams.get('q') ?? '', sessionBoardAudience, scopedRows);
        }
      } catch (error) { return jsonRes(res, 400, {ok:false,error:error instanceof Error ? error.message : 'invalid_session_page'}); }
      const larkRows = page.sessions.filter(row=>row.provider!=='wecom') as ReturnType<typeof aggregator.getSessions>;
      const enriched = enrichSessionsWithGroupNames(larkRows.map(row=>{
        const name = row.larkAppId ? nameOf(row.larkAppId) : undefined;
        const named = name && name !== row.botName ? { ...row, botName: name } : row;
        if (!row.larkAppId || !refreshedAppIds) return named;
        // Whole bot failed this round (request error, or heartbeat expired and
        // it left the registry): every cached row for it is an old snapshot.
        if (!refreshedAppIds.has(row.larkAppId)) return { ...named, snapshotStale: true };
        // Bot answered, but this row was absent from its authoritative snapshot
        // (an empty/partial success leaves upsert-only ghost rows in the
        // aggregator). Per-session coverage keeps those rows marked stale.
        const freshIds = freshSessionIdsByApp?.get(row.larkAppId);
        if (freshIds && !freshIds.has(String(row.sessionId))) return { ...named, snapshotStale: true };
        return named;
      }),groupPresentation);
      const browserLark = projectSessionPreviewsForBrowser(enriched);
      lazyTopicLinkBackfill.trigger(browserLark);
      const projected = new Map((projectSessionsForAudience(browserLark,sessionBoardAudience) as Array<Record<string,unknown>&{sessionId:string}>).map(row=>[row.sessionId,row]));
      const sessions = page.sessions.flatMap(row=>row.provider==='wecom'?[row]:projected.has(row.sessionId)?[projected.get(row.sessionId)!]:[]);
      const sessionTitleMode = url.searchParams.get('view') === 'board'
        && (sessionBoardAudience === 'management' || sessionBoardAudience === 'workbench')
        ? currentTitleMode() : undefined;
      const view = url.searchParams.get('view');
      let listRows = projectSessionRowsForList(attachSessionTaskStatus(sessions, includeTaskStatus), view);
      let sessionTotal: number | undefined;
      let sessionTruncated: boolean | undefined;
      if (sessionListQuery.limit !== null) {
        const top = selectTopSessions(listRows, sessionListQuery.limit);
        listRows = top.sessions;
        sessionTotal = top.total;
        sessionTruncated = top.truncated;
      }
      const selectedContentMatches = sessionListQuery.limit !== null && page.contentMatches
        ? selectContentMatchesForSessions(page.contentMatches, listRows)
        : undefined;
      if (sessionListQuery.compact) {
        listRows = compactSessionRows(listRows, sessionBoardAudience) as typeof listRows;
      }
      const packed = acceptsPackedSessionPage(req.headers.accept) && (view === 'board' || view === 'closed')
        ? packSessionRows(listRows)
        : undefined;
      res.setHeader('vary', 'Accept');
      return jsonRes(res,200,{
        ...page,
        ...providerFields,
        sessionTitleMode,
        ...(sessionTotal !== undefined ? { total: sessionTotal, truncated: sessionTruncated } : {}),
        ...(selectedContentMatches ? { contentMatches: selectedContentMatches } : {}),
        ...(packed ? { sessionFields: packed.sessionFields, sessionStrings: packed.sessionStrings } : {}),
        sessions: packed ? packed.sessions : listRows,
      });
    }

    // Desktop / operator UI: aggregate pending ask-hooks across daemons.
    if (req.method === 'GET' && url.pathname === '/api/asks/pending') {
      const daemons = registry.list();
      const asks: unknown[] = [];
      await Promise.all(daemons.map(async (d) => {
        try {
          const upstream = await fetchDaemonIpc(d.ipcPort, '/api/asks/pending', {
            signal: AbortSignal.timeout(2_000),
          });
          if (!upstream.ok) return;
          const body = await upstream.json() as { asks?: unknown[] };
          for (const a of body.asks ?? []) {
            asks.push({
              ...(typeof a === 'object' && a ? a : {}),
              botName: d.botName,
              larkAppId: d.larkAppId,
            });
          }
        } catch {
          /* offline daemon */
        }
      }));
      return jsonRes(res, 200, { asks });
    }

    if (req.method === 'POST' && url.pathname === '/api/asks/answer') {
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const parsed = parseDashboardAskAnswerRequest(body);
      if (!parsed.ok) {
        return jsonRes(res, 400, { ok: false, error: parsed.error });
      }
      const upstream = await proxyDashboardAskAnswer(parsed.value, proxyToDaemon);
      res.writeHead(upstream.status, { 'content-type': upstream.contentType });
      res.end(upstream.body);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/sessions/cleanup-idle') {
      let body: { olderThanHours?: unknown; sessionIds?: unknown };
      try {
        body = await readJsonBody(req) as { olderThanHours?: unknown; sessionIds?: unknown };
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const olderThanHours = parseIdleCleanupHours(body?.olderThanHours);
      if (olderThanHours === null) return jsonRes(res, 400, { ok: false, error: 'invalid_threshold' });

      // WYSIWYG: the UI scopes cleanup to the rows currently visible under the
      // page filters and sends their sessionIds, so the closed set matches the
      // confirmed count. We still hand the scoped rows to cleanupIdleSessions,
      // which re-validates each is a genuine idle candidate — a stale/forged id
      // can never close a non-idle session. Omitting sessionIds (e.g. an older
      // client) falls back to a deployment-wide sweep. Cap the id set so a giant
      // body can't blow up the Set build.
      const idScope = Array.isArray(body?.sessionIds)
        ? new Set((body.sessionIds as unknown[]).slice(0, 10000).map(String))
        : null;
      const rows = aggregator.getSessions();
      const scoped = idScope ? rows.filter(s => idScope.has(s.sessionId)) : rows;

      const result = await cleanupIdleSessions(scoped, olderThanHours, async s => {
        try {
          const upstream = await proxyToDaemon(
            s.larkAppId as string,
            `/api/sessions/${encodeURIComponent(s.sessionId)}/close`,
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idleCleanup: true, idleCleanupSource: 'manual' }), signal: AbortSignal.timeout(dashboardSessionActionTimeoutMs('close')) },
          );
          const text = await upstream.text();
          let parsed: any = null;
          try { parsed = JSON.parse(text); } catch { /* tolerate */ }
          // The daemon close route always replies 200 {ok:true}; treat anything
          // else (incl. an unparseable/missing body) as a failure rather than a
          // silent success.
          const ok = upstream.ok && parsed?.ok === true;
          // A residual is NOT a failure (the row closed) but must not be counted
          // as a clean close either: an idle/workerless mojo row can carry a
          // parked lineage, so this path really does produce them.
          const residual = ok ? parseCloseResidual(parsed) : undefined;
          return {
            sessionId: s.sessionId,
            ok,
            archiveError: parsed?.archiveError,
            ...(residual ? { residual } : {}),
            error: ok ? undefined : (parsed?.error ?? `http_${upstream.status}`),
          };
        } catch (e: any) {
          return { sessionId: s.sessionId, ok: false, error: e?.message ?? String(e) };
        }
      });
      return jsonRes(res, 200, result);
    }
    if (await handleInsightsTrajectoryApi(req, res, url, {
      canManageHost: authed,
      isHostOwner: legacyAuthed || platformOwner,
      enforceCsrf: () => Boolean(requestIdentity && enforceControlCsrf(req, res, requestIdentity)),
      listSessions: () => aggregator.getSessions(),
      getSession: (sid) => aggregator.getSession(sid),
      invalidateInsightsSummary: () => insightsSummaryCache.clear(),
    })) return;
    if (req.method === 'GET' && url.pathname === '/api/insights/summary') {
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') ?? '200', 10) || 200, 1), 500);
      const overview = await insightsSummaryCache.get(limit, { force: url.searchParams.get('refresh') === '1' });
      return jsonRes(res, 200, { ok: true, overview });
    }
    if (req.method === 'GET' && url.pathname === '/api/schedules') {
      // Public-read carve-out: the row carries CONTENT (prompt = business
      // instructions) and a bound `workingDir` (repo/customer path) — strip
      // both for anonymous visitors. The schedules page only renders
      // name/timing/status, so nothing degrades.
      const rawSchedules = aggregator.getSchedules();
      const schedules = authed
        ? rawSchedules.map(schedule => stripSchedulePreconditionMaterial(schedule))
        : redactSchedulesForPublic(rawSchedules);
      // Effective schedule timezone: nextRunAt/lastRunAt instants must be
      // rendered in the zone the scheduler fires in (not the viewer's browser
      // zone), so the web schedule/overview lists match cron/card/CLI displays.
      return jsonRes(res, 200, { schedules, timezone: scheduleTimeZone() });
    }
    if (await handlePersonalSubstitutePlatformStatusApi(
      req, res, url, requestIdentity, personalSubstitutePlatformApiDeps,
    )) return;
    if (await handlePersonalSubstitutePrivateBotP2pApi(
      req, res, url, requestIdentity, personalSubstitutePrivateBotP2pApiDeps, readJsonBody,
    )) return;
    if (req.method === 'GET' && url.pathname === '/api/settings') {
      const dashboardSettings = resolveDashboardSettings();
      // `authed` lets the Settings page disable toggles for read-only
      // visitors up front, instead of letting them flip a switch that
      // 401s + rolls back on save.
      // `lang` is the global UI locale (single source of truth shared with
      // `botmux lang` and the Feishu cards) — the web UI reads it as its
      // authoritative initial language when set.
      // `bound` reflects central-platform binding; the Settings UI only shows the
      // 远程访问 toggle when bound (the central URLs are meaningless otherwise).
      return jsonRes(res, 200, {
        settings: authed ? dashboardSettings : redactSettingsForPublic(dashboardSettings),
        lang: readGlobalConfig().lang ?? null,
        authed,
        // 「终端」页只对本机 legacy 管理身份开放（同 /api/host-terminal 门禁）：带平台角色头
        // 的协管者虽然 authed 也看不到入口。平台机器 Dashboard（`m-`）反代不注入角色头，
        // 那里进来的机器主人和协管者都解析成 legacy 身份，能看到。
        hostTerminal: legacyAuthed,
        bound: readPlatformBinding() !== null,
        ...(authed ? {
          configuredBotCount: readConfiguredBotCount(BOTS_JSON_PATH),
          platforms: platformTunnels.status().map(status => ({
            ...status,
            primary: readPlatformBinding()?.platformUrl === status.platformUrl,
          })),
        } : {}),
      });
    }
    if (req.method === 'PUT' && url.pathname === '/api/settings') {
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      if (!legacyAuthed && hasHostOwnerOnlySettingsKey(parsed)) {
        return jsonRes(res, 403, { ok: false, error: 'legacy_owner_required' });
      }
      const result = await applySettingsWrite(parsed, settingsWriteApplierDeps, { allowHostOwnerKeys: legacyAuthed });
      if (!result.ok) {
        const body: Record<string, unknown> = { ok: false, error: result.error };
        if ('feishuLoginQr' in result && result.feishuLoginQr) body.feishuLoginQr = result.feishuLoginQr;
        return jsonRes(res, result.error === 'personalSubstitute_config_changed' ? 409 : 400, body);
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && Object.hasOwn(parsed, 'larkOpenApiBaseUrls')) {
        await broadcastOpenApiTransportReload();
      }
      return jsonRes(res, 200, { ok: true, settings: result.settings });
    }

    if (req.method === 'POST' && url.pathname === '/api/settings/personal-substitute/migrate') {
      if (!authed) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
      let body: unknown;
      try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const record = body && typeof body === 'object' && !Array.isArray(body)
        ? body as Record<string, unknown> : undefined;
      const targetBotAppId = typeof record?.targetBotAppId === 'string' ? record.targetBotAppId : '';
      if (!targetBotAppId) return jsonRes(res, 400, { ok: false, error: 'personalSubstitute_target_required' });
      const rawConfig = record?.config;
      if (rawConfig !== undefined && (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig))) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_personalSubstitute' });
      }
      const rawRetryIds = record?.retryBotAppIds;
      if (rawRetryIds !== undefined && !Array.isArray(rawRetryIds)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_personalSubstitute_retryBotAppIds' });
      }
      const retryBotAppIds = Array.isArray(rawRetryIds)
        ? rawRetryIds.filter((value): value is string => typeof value === 'string') : [];
      try {
        const deps = defaultPersonalSubstituteMigrationDeps();
        deps.validatePlatform = config => validatePersonalSubstitutePlatformConfig(config, personalSubstitutePlatformApiDeps);
        deps.writeGlobal = async (personal, expectedCurrent) => {
          await runDurableConfigMutation({
            scope: 'global', path: globalConfigPath(),
            mutation: async _boundPath => {
              invalidateGlobalConfigCache();
              const { writePersonalSubstituteMigrationConfig } = await import('./global-config.js');
              writePersonalSubstituteMigrationConfig(personal, { current: expectedCurrent });
            },
          });
        };
        const result = await migratePersonalSubstitute({
          revision: record?.revision,
          targetBotAppId,
          ...(rawConfig !== undefined ? { config: rawConfig as PersonalSubstituteGlobalConfig } : {}),
          ...(record?.confirmAccessExpansion === true ? { confirmAccessExpansion: true } : {}),
        }, deps);
        const knownBotIds = new Set(deps.loadBots().map(bot => bot.larkAppId));
        const reloadBotAppIds = [...new Set([
          ...result.clearedBotAppIds,
          ...retryBotAppIds.filter(appId => knownBotIds.has(appId)),
        ])];
        for (const appId of reloadBotAppIds) {
          const daemon = registry.list().find(candidate => candidate.larkAppId === appId);
          if (!daemon) continue;
          try {
            await fetchDaemonIpc(daemon.ipcPort, '/api/bot-config/reload', { method: 'POST' });
          } catch (error) {
            result.failed.push({ larkAppId: appId, reason: `reload_failed: ${error instanceof Error ? error.message : String(error)}` });
          }
        }
        invalidateGlobalConfigCache();
        return jsonRes(res, 200, {
          ok: true,
          partial: result.failed.length > 0,
          failedBotAppIds: [...new Set(result.failed.map(item => item.larkAppId))],
          failures: result.failed,
          settings: resolveDashboardSettings(),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason === 'personalSubstitute_config_changed') return jsonRes(res, 409, { ok: false, error: reason });
        const status = reason.startsWith('personalSubstitute_') || reason.startsWith('invalid_personalSubstitute') ? 400 : 500;
        return jsonRes(res, status, { ok: false, error: reason });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/autostart') {
      // 开机自启是机器级**运营配置**，与 settings/schedules/groups 同档，
      // 所以随 dashboard:manage 一起放开给协管者（刻意，不是漏改）。
      if (!authed) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
      res.setHeader('cache-control', 'no-store');
      return jsonRes(res, 200, { ok: true, state: await dashboardAutostart.getState() });
    }
    if (req.method === 'PUT' && url.pathname === '/api/autostart') {
      if (!authed) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
      res.setHeader('cache-control', 'no-store');
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const parsed = parseAutostartWrite(body);
      if (!parsed.ok) return jsonRes(res, 400, { ok: false, error: 'invalid_body' });
      try {
        const state = await dashboardAutostart.setEnabled(parsed.enabled);
        return jsonRes(res, 200, { ok: true, state });
      } catch (error) {
        if (error instanceof DashboardAutostartError) {
          logger.warn(`[dashboard-autostart] ${error.code}: ${error.message}`);
          return jsonRes(res, dashboardAutostartErrorStatus(error), {
            ok: false,
            error: error.code,
          });
        }
        throw error;
      }
    }

    // ─── Version & manual update ─────────────────────────────────────────────
    // Global package updates and a host restart are privileged: none of these paths
    // are on PUBLIC_READ_PATHS, so decideDashboardAuth already 401s an
    // unauthenticated caller (in both normal and public-read mode). The explicit
    // `authed` guards on the two mutations are defense-in-depth for host actions.
    if (req.method === 'GET' && url.pathname.startsWith('/api/update/operations/')) {
      if (!legacyAuthed) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
      const id = url.pathname.slice('/api/update/operations/'.length);
      if (!validUpdateOperationId(id)) return jsonRes(res, 400, { ok: false, error: 'invalid_update_operation' });
      const result = updateOperations.get(id);
      return jsonRes(res, result.status, result.body);
    }

    if (req.method === 'GET' && url.pathname === '/api/update/status') {
      const current = currentInstalledVersion();
      // Display/classification only — deliberately NOT a plan root. It feeds
      // `currentUpdateStrategy` (which handles the compiled binary's "/" correctly)
      // and the manager label shown when nothing else resolves. Named distinctly from
      // the `packageRoot` variables that DO reach resolveGlobalInstallPlan, so the two
      // uses cannot be confused (and so the source guard in
      // test/binary-self-update.test.ts can tell them apart).
      const classifyRoot = lastSuccessfulUpdatePlan?.activePackageRoot ?? botmuxInstallRoot();
      const installManager = detectGlobalInstallManager(classifyRoot);
      // A compiled binary has no package.json, so `classifyRoot` is "/" and the
      // plan resolution always fails — which used to grey out the update button
      // and tell an npm user their install method is unsupported. Resolve the
      // strategy by BINARY LOCATION first; only fall back to the package-root
      // classification for the Node path (unchanged there).
      const updateStrategy = pendingBinaryRestart
        ? { kind: 'self-replace' as const, target: pendingBinaryRestart.target }
        : currentUpdateStrategy(classifyRoot);
      const installPlan = updateStrategy.kind === 'package-manager'
        ? tryResolveGlobalInstallPlan(updateStrategy.packageRoot)
        : null;
      // 本平台没有发布资产（如 win32）时保持旧行为：按钮禁用。
      const releaseInstallAvailable = updateStrategy.kind === 'install-release' && releaseAssetName() !== null;
      const selfReplace = updateStrategy.kind === 'self-replace' || releaseInstallAvailable;
      // Compare against the npm `latest` dist-tag (always stable; the update
      // button installs `@latest`). isNewerVersion uses semver precedence, so a
      // canary running AHEAD of the latest stable (e.g. 2.87.0-canary.0 vs
      // 2.86.0) is NOT flagged behind — exactly the canary case we want.
      const latestResult = await cachedLatestVersion(url.searchParams.get('refresh') === '1');
      const latest = latestResult.value;
      let configuredUpdateTargets: ReturnType<typeof selectCodexRuntimeUpdateTargets> = [];
      try {
        configuredUpdateTargets = await resolveDashboardRuntimeUpdateTargets(
          loadBotConfigsAllowMissingDefault(), undefined, readBuiltinCodexUpdateSource,
        );
      } catch {
        // Config unreadable or an adapter unavailable: fail closed and hide
        // persisted badges whose continued relevance cannot be established.
      }
      const cliUpdates = filterCliRuntimeUpdateEntriesForTargets(
        listCliRuntimeUpdateEntries(config.session.dataDir),
        configuredUpdateTargets,
      ).map((entry) => ({
        cliId: entry.cliId,
        runtimeId: entry.runtimeId,
        displayName: entry.displayName,
        binPath: entry.binPath,
        provider: entry.provider,
        managed: entry.managed,
        current: entry.current,
        latest: entry.latest,
        updateAvailable: entry.updateAvailable,
        updateCommand: entry.updateCommand,
        ...(entry.installTarget ? { installTarget: entry.installTarget } : {}),
        lastCheckedAt: entry.lastCheckedAt,
      }));
      const sourceInstall = isLocalDevInstall();
      const sourceReleasePending = sourceInstall && !!pendingBinaryRestart;
      const localDev = sourceInstall && !pendingBinaryRestart;
      const canChangeVersion = !sourceReleasePending && (installPlan !== null || selfReplace);
      const runningDaemons = registry.list().map(d => ({
        larkAppId: d.larkAppId,
        version: d.botmuxVersion,
      }));
      // In the compiled binary `current` is this dashboard process's OWN baked
      // version (install-info.ts: bakedBinaryVersion shadows the install tree),
      // not what install.sh last put on disk, so "running daemon vs disk" is
      // undetermined there — say nothing rather than invert after a partial
      // respawn. A Node install reads package.json, which is the disk.
      const diskVersion = pendingBinaryRestart?.version ?? (isStandaloneBinary() ? undefined : current);
      const runningDaemonRestartHint = formatRunningDaemonsRestartSummary(
        runningDaemons.map(d => d.version),
        diskVersion,
      );
      return jsonRes(res, 200, {
        current,
        ...(diskVersion ? { diskVersion } : {}),
        latest,
        versionLookupOk: latestResult.lookupOk,
        latestSource: latestResult.source,
        behind: !!latest && isNewerVersion(latest, current),
        runningDaemons,
        ...(runningDaemonRestartHint ? { runningDaemonRestartHint } : {}),
        cliBehind: cliUpdates.some((entry) => entry.updateAvailable),
        cliUpdates,
        localDevInstall: localDev,
        sourceReleaseAvailable: localDev && releaseAssetName() !== null,
        sourceReleasePending,
        ...(sourceReleaseBackup ? { sourceReleaseBackup } : {}),
        // Local-dev can self-update via git pull + build only when the checkout
        // the wrapper points at is a real git worktree; otherwise the button
        // stays disabled (there is nothing to pull).
        localDevUpdatable: localDev && isGitWorktree(resolveLocalDevCheckoutDir()),
        updateSupported: canChangeVersion,
        releaseInstallRequired: releaseInstallAvailable,
        rollbackSupported: canChangeVersion,
        // The standalone binary is not owned by a package manager; report it as
        // its own kind rather than letting the UI claim "npm/pnpm/Bun only".
        updateManager: selfReplace ? 'binary' : (installPlan?.manager ?? installManager),
        updateCommand: selfReplace
          ? `botmux update（下载官方版本至 ${updateStrategy.target}）`
          : installPlan ? formatGlobalInstallCommand(installPlan) : null,
        node: checkNode(),
        installs: detectBotmuxInstalls(),
        // In-process only: a CLI/maintenance update in another process holds
        // the same file lock but does not flip this flag. The UI treats a 409
        // plus `updateInFlight === false` as a cross-process update with unknown
        // progress rather than declaring success.
        updateInFlight: updateInFlight || updateOperations.isRunning,
        ...(binaryUpdateProgress ? { binaryUpdate: binaryUpdateProgress } : {}),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/update/versions') {
      const current = currentInstalledVersion();
      const result = await cachedRollbackVersions(current, url.searchParams.get('refresh') === '1');
      return jsonRes(res, 200, { current, ok: result.ok, versions: result.versions });
    }

    if (req.method === 'GET' && url.pathname === '/api/update/changelog') {
      const current = currentInstalledVersion();
      const result = await cachedChangelog(current);
      return jsonRes(res, 200, {
        current,
        ok: result.ok,
        rateLimited: result.rateLimited === true,
        releases: result.releases,
        releasesUrl: `https://github.com/${GITHUB_REPO}/releases`,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/update/local-dev/preview') {
      if (!legacyAuthed) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
      if (!isLocalDevInstall()) return jsonRes(res, 400, { ok: false, error: 'not_a_worktree' });
      if (updateInFlight || updateOperations.isRunning || hasActiveRestartLease()) return jsonRes(res, 409, { ok: false, error: 'update_in_flight' });
      updateInFlight = true;
      try {
        const preview = await withFileLock(globalInstallUpdateLockTarget(), async () => {
          if (hasActiveRestartLease()) throw Object.assign(new Error('restart_in_flight'), { code: 'restart_in_flight' });
          return localDevForceUpdates.preview(resolveLocalDevCheckoutDir());
        }, { maxWaitMs: 2_000 });
        return jsonRes(res, 200, { ok: true, ...preview });
      } catch (e) {
        const error = e instanceof FileLockTimeoutError ? 'update_in_flight' : (e as { code?: string }).code ?? 'install_failed';
        return jsonRes(res, 409, { ok: false, error, detail: e instanceof Error ? e.message : String(e) });
      } finally { updateInFlight = false; }
    }

    if (req.method === 'POST' && url.pathname === '/api/update/run') {
      // owner-only：这条会 git pull + 重建，等于改机器上实际运行的代码。协管者的
      // `dashboard:manage` 只覆盖「运营配置」（settings/schedules/groups/autostart），
      // 不含「改代码并重启」——那属于 debug shell 同一档的整机控制权。
      if (!legacyAuthed) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
      let forceToken: string | undefined;
      let sourceReleaseVersion: string | undefined;
      if (req.headers['content-type']?.includes('application/json')) {
        try {
          const body = await readJsonBody(req, 4096) as { forceLocal?: unknown; previewToken?: unknown; installRelease?: unknown; version?: unknown } | null;
          if (body?.installRelease !== undefined) {
            if (body.installRelease !== true || !isLocalDevInstall() || releaseAssetName() === null
              || typeof body.version !== 'string' || !isCanonicalStableVersion(body.version)
              || Object.keys(body).some(key => key !== 'installRelease' && key !== 'version')) {
              return jsonRes(res, 400, { ok: false, error: 'invalid_source_release_install' });
            }
            sourceReleaseVersion = body.version;
          } else if (body?.forceLocal !== undefined) {
            if (body.forceLocal !== true || typeof body.previewToken !== 'string' || !body.previewToken || !isLocalDevInstall()) {
              return jsonRes(res, 400, { ok: false, error: 'invalid_force_update' });
            }
            forceToken = body.previewToken;
          }
        } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      }
      const executeUpdate = async (): Promise<DashboardUpdateResponse> => {
        const reply = (status: number, body: Record<string, unknown>): DashboardUpdateResponse => ({ status, body });
        restoreSourceReleaseInstall();
        if (isLocalDevInstall() && pendingBinaryRestart) return reply(409, { ok: false, error: 'source_release_restart_required' });
        if (sourceReleaseVersion) {
          if (updateInFlight) return reply(409, { ok: false, error: 'update_in_flight' });
          updateInFlight = true;
          let acquired = false;
          let blockedByRestart = false;
          let oldVersion = '';
          let source: string | undefined;
          let blockedBySourceRelease = false;
          let installed: Awaited<ReturnType<SourceReleaseInstall['install']>> | undefined;
          try {
            const latest = await cachedLatestVersion(false);
            if (!latest.value) return reply(503, { ok: false, error: 'version_lookup_failed' });
            if (latest.value !== sourceReleaseVersion) return reply(409, { ok: false, error: 'source_release_version_changed' });
            oldVersion = currentInstalledVersion();
            await withFileLock(globalInstallUpdateLockTarget(), async () => {
              acquired = true;
              if (hasActiveRestartLease()) { blockedByRestart = true; return; }
              restoreSourceReleaseInstall();
              if (pendingBinaryRestart) { blockedBySourceRelease = true; return; }
              installed = await sourceReleaseInstall.install(sourceReleaseVersion!, botmuxInstallRoot(), async (target, beforeSwap) => {
                const result = await applyStandaloneUpdate(sourceReleaseVersion!, {
                  currentVersion: oldVersion, target, updateTarget: parseUpdateTarget(sourceReleaseVersion!)!,
                }, {
                  onProgress: progress => {
                    if (progress.phase === 'swap') beforeSwap();
                    binaryUpdateProgress = { version: sourceReleaseVersion!, ...progress };
                  },
                });
                if (result.skipped) throw new Error('source release installation was skipped');
                source = result.source;
              });
              pendingLocalDevRestart = undefined;
              pendingBinaryRestart = installed.state === 'completed' ? undefined : { target: installed.target, version: installed.version };
              if (installed.state === 'completed') sourceReleaseBackup = undefined;
            }, { maxWaitMs: 2_000 });
          } catch (error) {
            if (!acquired && error instanceof FileLockTimeoutError) return reply(409, { ok: false, error: 'update_in_flight' });
            const code = (error as { code?: unknown }).code;
            return reply(typeof code === 'string' && code.startsWith('source_release_') ? 409 : 500, {
              ok: false, error: typeof code === 'string' ? code : 'install_failed',
              detail: error instanceof Error ? error.message : String(error),
            });
          } finally {
            updateInFlight = false;
            binaryUpdateProgress = undefined;
          }
          if (blockedByRestart) return reply(409, { ok: false, error: 'restart_in_flight' });
          if (blockedBySourceRelease) return reply(409, { ok: false, error: 'source_release_restart_required' });
          return reply(200, {
            ok: true, oldVersion, newVersion: sourceReleaseVersion, source,
            changed: installed?.state !== 'completed', restartRequired: installed?.state !== 'completed',
            manager: 'binary', sourceReleaseInstalled: true,
            ...(installed?.state === 'completed' ? { sourceReleaseCompleted: true } : {}),
            backupLauncher: installed?.backupLauncher,
          });
        }
        // 本地 checkout：走 git pull --ff-only + bun run build（与 CLI cmdUpgradeLocalDev
        // 共用 local-dev-update 逻辑），而不是全局包管理器安装。重启仍走下方
        // /api/update/restart 的 lease/intent 路径。
        if (isLocalDevInstall() && !pendingBinaryRestart) {
          const node = checkNode();
          if (!node.ok) return reply(400, { ok: false, error: 'node_too_old', node });
          if (updateInFlight) return reply(409, { ok: false, error: 'update_in_flight' });
          updateInFlight = true;
          let acquired = false;
          let blockedByRestart = false;
          let result: Awaited<ReturnType<typeof runLocalDevUpdate>> | undefined;
          let blockedBySourceRelease = false;
          try {
            await withFileLock(globalInstallUpdateLockTarget(), async () => {
              acquired = true;
              if (hasActiveRestartLease()) { blockedByRestart = true; return; }
              restoreSourceReleaseInstall();
              if (pendingBinaryRestart) { blockedBySourceRelease = true; return; }
              pendingLocalDevRestart = undefined;
              result = await runLocalDevUpdate(forceToken);
            }, { maxWaitMs: 2_000 });
          } catch (e) {
            if (!acquired && e instanceof FileLockTimeoutError) return reply(409, { ok: false, error: 'update_in_flight' });
            const code = (e as { code?: string }).code;
            const backupRef = (e as { backupRef?: string }).backupRef;
            const backupStash = (e as { backupStash?: string }).backupStash;
            if (typeof code === 'string' && code.startsWith('local_update_')) {
              return reply(409, { ok: false, error: code, backupRef });
            }
            if (code === 'dirty_worktree') {
              return reply(409, {
                ok: false, error: 'dirty_worktree',
                detail: (e as { status?: string }).status ?? '',
                dir: (e as { dir?: string }).dir ?? '',
              });
            }
            if (code === 'not_a_worktree') {
              return reply(400, { ok: false, error: 'not_a_worktree', dir: (e as { dir?: string }).dir ?? '' });
            }
            return reply(500, { ok: false, error: 'install_failed', detail: e instanceof Error ? e.message : String(e), backupRef, backupStash });
          } finally {
            updateInFlight = false;
          }
          if (blockedByRestart) return reply(409, { ok: false, error: 'restart_in_flight' });
          if (blockedBySourceRelease) return reply(409, { ok: false, error: 'source_release_restart_required' });
          // Pin THIS build's checkout + HEAD so the follow-up restart applies it,
          // even if the wrapper is re-pointed by a concurrent `use:here` before the
          // user confirms the restart. Consumed (and re-verified) in /api/update/restart.
          if (result) pendingLocalDevRestart = { dir: result.dir, head: result.head };
          return reply(200, {
            ok: true,
            // Versions of the checkout we actually updated (may differ from the
            // running process's install root when wrapper→B, dashboard runs A).
            oldVersion: result?.oldVersion ?? '',
            newVersion: result?.newVersion ?? '',
            // changed = HEAD advanced (or version string changed) — for display.
            changed: result?.changed === true || result?.oldVersion !== result?.newVersion,
            // A successful build regenerates dist/, so a restart is ALWAYS needed
            // to apply it — independent of whether HEAD moved (the checkout may
            // have been pulled already and only needed a build).
            restartRequired: true,
            localDev: true,
            backupRef: result?.backupRef,
          });
        }
        // 编译版独立二进制（install.sh 形态）：没有包管理器拥有这个文件，改为下载
        // 对应平台的 release 资产、校验 SHA-256 后原子替换自身。npm 子包形态不走
        // 这里 —— 那棵树归 npm 所有，交回 npm 更新（见 binary-self-update.ts 头部）。
        const runStrategy = pendingBinaryRestart
          ? { kind: 'self-replace' as const, target: pendingBinaryRestart.target }
          : currentUpdateStrategy(botmuxInstallRoot());
        if (runStrategy.kind === 'self-replace' || runStrategy.kind === 'install-release') {
          if (runStrategy.kind === 'install-release' && releaseAssetName() === null) {
            return reply(400, { ok: false, error: 'release_asset_unavailable' });
          }
          if (updateInFlight) return reply(409, { ok: false, error: 'update_in_flight' });
          updateInFlight = true;
          let acquired = false;
          let blockedByRestart = false;
          let oldVersion = '';
          let newVersion = '';
          let skipped: string | undefined;
          let source: string | undefined;
          try {
            const latest = await cachedLatestVersion(false);
            if (!latest.value) {
              return reply(503, { ok: false, error: 'version_lookup_failed' });
            }
            oldVersion = currentInstalledVersion();
            newVersion = latest.value;
            await withFileLock(globalInstallUpdateLockTarget(), async () => {
              acquired = true;
              if (hasActiveRestartLease()) { blockedByRestart = true; return; }
              const result = await applyStandaloneUpdate(newVersion, {
                currentVersion: oldVersion, target: runStrategy.target,
              }, {
                onProgress: (progress) => {
                  binaryUpdateProgress = { version: newVersion, ...progress };
                },
              });
              if (result.skipped) { skipped = result.reason; return; }
              source = result.source;
              pendingBinaryRestart = { target: runStrategy.target, version: newVersion };
            }, { maxWaitMs: 2_000 });
          } catch (e) {
            if (!acquired && e instanceof FileLockTimeoutError) return reply(409, { ok: false, error: 'update_in_flight' });
            return reply(500, { ok: false, error: 'install_failed', detail: e instanceof Error ? e.message : String(e) });
          } finally {
            updateInFlight = false;
            binaryUpdateProgress = undefined;
          }
          if (blockedByRestart) return reply(409, { ok: false, error: 'restart_in_flight' });
          if (skipped) return reply(200, {
            ok: true, oldVersion, newVersion: oldVersion, resolvedVersion: newVersion,
            changed: false, restartRequired: false, skipped, manager: 'binary',
          });
          return reply(200, {
            ok: true,
            oldVersion,
            newVersion,
            source,
            // The swapped binary is on disk but THIS process still runs (and reports)
            // the old baked version, so `changed` cannot be derived by re-reading —
            // it is the version comparison that decided to update at all.
            changed: newVersion !== oldVersion,
            restartRequired: true,
            manager: 'binary',
          });
        }
        let installPlan: GlobalInstallPlan;
        try {
          // ⚠️ NOT `botmuxInstallRoot()`: for a compiled binary that is "/" and the
          // resolve below throws, which is the very defect this PR fixes. The
          // strategy resolved above already carries the right root (the sibling main
          // package for an npm/pnpm/Bun subpackage; the running install root under
          // Node). `lastSuccessfulUpdatePlan` still wins so a pnpm update keeps using
          // the stable symlink it resolved last time.
          const packageRoot = lastSuccessfulUpdatePlan?.activePackageRoot
            ?? (runStrategy.kind === 'package-manager' ? runStrategy.packageRoot : botmuxInstallRoot());
          installPlan = resolveGlobalInstallPlan(packageRoot);
        } catch (error) {
          if (error instanceof UnsupportedGlobalInstallError) {
            return reply(400, {
              ok: false,
              error: 'unsupported_install_method',
              manager: error.manager,
            });
          }
          throw error;
        }
        const node = checkNode();
        if (!node.ok) return reply(400, { ok: false, error: 'node_too_old', node });
        if (updateInFlight) return reply(409, { ok: false, error: 'update_in_flight' });
        updateInFlight = true;
        let oldVersion = '';
        // Acquire the shared cross-process lock so a scheduled maintenance
        // auto-update (running in the bot-0 daemon) can't update the same global
        // install concurrently. `acquired` distinguishes "lock held by
        // maintenance" (409) from "the package manager failed" (500). Short wait:
        // don't block the request on a full in-progress install — report busy fast.
        let acquired = false;
        let blockedByRestart = false;
        try {
          await withFileLock(globalInstallUpdateLockTarget(), async () => {
            acquired = true;
            if (hasActiveRestartLease()) {
              blockedByRestart = true;
              return;
            }
            oldVersion = botmuxVersionAt(installPlan.activePackageRoot);
            await runGlobalInstall(installPlan);
          }, { maxWaitMs: 2_000 });
        } catch (e) {
          if (!acquired && e instanceof FileLockTimeoutError) return reply(409, { ok: false, error: 'update_in_flight' });
          return reply(500, { ok: false, error: 'install_failed', detail: e instanceof Error ? e.message : String(e) });
        } finally {
          updateInFlight = false;
        }
        if (blockedByRestart) return reply(409, { ok: false, error: 'restart_in_flight' });
        // Read the DISK, not `botmuxVersionAt`: for a compiled binary the baked
        // version takes priority and would report this process's OLD version even
        // though npm just rewrote package.json (measured) — making `changed` always
        // false and the "restart to apply" prompt never appear.
        const newVersion = diskVersionAt(installPlan.activePackageRoot);
        lastSuccessfulUpdatePlan = installPlan;
        return reply(200, {
          ok: true,
          oldVersion,
          newVersion,
          changed: newVersion !== oldVersion,
          manager: installPlan.manager,
        });
      };
      if (url.searchParams.get('async') === '1') {
        const id = url.searchParams.get('operationId') ?? '';
        if (!validUpdateOperationId(id)) return jsonRes(res, 400, { ok: false, error: 'invalid_update_operation' });
        const result = updateOperations.start(id, JSON.stringify({ forceToken, sourceReleaseVersion }), executeUpdate);
        return jsonRes(res, result.status, result.body);
      }
      if (updateOperations.isRunning) return jsonRes(res, 409, { ok: false, error: 'update_in_flight' });
      const result = await executeUpdate();
      return jsonRes(res, result.status, result.body);
    }

    if (req.method === 'POST' && url.pathname === '/api/update/rollback') {
      // owner-only，同 /api/update/run（回滚同样改运行中的代码）。
      if (!legacyAuthed) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
      if (isLocalDevInstall()) return jsonRes(res, 400, { ok: false, error: 'local_dev_no_update' });

      let targetVersion = '';
      try {
        const parsed = await readJsonBody(req);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return jsonRes(res, 400, { ok: false, error: 'invalid_version' });
        }
        const body = parsed as Record<string, unknown>;
        if (Object.keys(body).length !== 1 || typeof body.version !== 'string' || !isCanonicalStableVersion(body.version)) {
          return jsonRes(res, 400, { ok: false, error: 'invalid_version' });
        }
        targetVersion = body.version;
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'invalid_json' });
      }

      if (updateOperations.isRunning) return jsonRes(res, 409, { ok: false, error: 'update_in_flight' });
      const rollback = await cachedRollbackVersions(currentInstalledVersion());
      if (!rollback.ok) return jsonRes(res, 503, { ok: false, error: 'versions_unavailable' });
      if (!rollback.versions.some(entry => entry.version === targetVersion)) {
        return jsonRes(res, 400, { ok: false, error: 'not_rollback_target' });
      }

      const rollbackStrategy = currentUpdateStrategy(botmuxInstallRoot());
      if (rollbackStrategy.kind === 'install-release' && releaseAssetName() === null) {
        return jsonRes(res, 400, { ok: false, error: 'release_asset_unavailable' });
      }
      const binaryTarget = rollbackStrategy.kind === 'self-replace' || rollbackStrategy.kind === 'install-release'
        ? rollbackStrategy.target
        : undefined;
      let installPlan: GlobalInstallPlan | undefined;
      if (rollbackStrategy.kind === 'package-manager') {
        try {
          const packageRoot = lastSuccessfulUpdatePlan?.activePackageRoot ?? rollbackStrategy.packageRoot;
          installPlan = withGlobalInstallRegistry(
            resolveGlobalInstallPlan(packageRoot, process.platform, `botmux@${targetVersion}`),
          );
        } catch (error) {
          if (error instanceof UnsupportedGlobalInstallError) {
            return jsonRes(res, 400, {
              ok: false,
              error: 'unsupported_install_method',
              manager: error.manager,
            });
          }
          throw error;
        }
        const node = checkNode();
        if (!node.ok) return jsonRes(res, 400, { ok: false, error: 'node_too_old', node });
      } else if (!binaryTarget) {
        return jsonRes(res, 400, {
          ok: false,
          error: 'unsupported_install_method',
          manager: 'unknown',
        });
      }
      // Re-check after the awaited version lookup above: an async update can
      // reserve an operation in that window. Check-and-set is synchronous, so
      // no reservation can interleave before the lock wait starts.
      if (updateInFlight || updateOperations.isRunning) {
        return jsonRes(res, 409, { ok: false, error: 'update_in_flight' });
      }
      updateInFlight = true;

      let acquired = false;
      let blockedByRestart = false;
      let invalidRollbackTarget = false;
      let installedVersionMismatch = '';
      let restartIntentError = '';
      let leaseId: string | null = null;
      let oldVersion = '';
      try {
        await withFileLock(globalInstallUpdateLockTarget(), async () => {
          acquired = true;
          if (hasActiveRestartLease()) {
            blockedByRestart = true;
            return;
          }

          oldVersion = installPlan ? botmuxVersionAt(installPlan.activePackageRoot) : currentInstalledVersion();
          if (compareVersions(targetVersion, oldVersion) >= 0) {
            invalidRollbackTarget = true;
            return;
          }

          let newVersion = targetVersion;
          if (installPlan) {
            await runGlobalInstall(installPlan);
            // diskVersionAt, not botmuxVersionAt: the baked version of a compiled
            // binary would never equal the rollback target, so this verification
            // would report a spurious `installed_version_mismatch` on every rollback.
            newVersion = diskVersionAt(installPlan.activePackageRoot);
            lastSuccessfulUpdatePlan = installPlan;
            if (newVersion !== targetVersion) {
              installedVersionMismatch = newVersion;
              return;
            }
          } else {
            await replaceStandaloneBinary(targetVersion, binaryTarget!, {
              onProgress: (progress) => {
                binaryUpdateProgress = { version: targetVersion, ...progress };
              },
            });
            pendingBinaryRestart = { target: binaryTarget!, version: targetVersion };
          }

          leaseId = claimRestartLease();
          if (!leaseId) {
            blockedByRestart = true;
            return;
          }
          try {
            writeRestartIntent({
              kind: 'rollback',
              oldVersion,
              newVersion,
              at: new Date().toISOString(),
            });
          } catch (error) {
            restartIntentError = error instanceof Error ? error.message : String(error);
            clearRestartLease(leaseId);
            leaseId = null;
            return;
          }

          // Keep the install lock through restart handoff: maintenance cannot
          // race in between the downgrade and the detached restart driver.
          await new Promise<void>((resolveLaunch) => {
            let launched = false;
            const launch = () => {
              if (launched) return;
              launched = true;
              try {
                const child = spawnDetachedRestart('dashboard', installPlan?.activePackageRoot, leaseId!, binaryTarget);
                if (!child.pid) throw new Error('restart driver did not start');
              } catch (error) {
                clearRestartLease(leaseId!);
                clearRestartIntent();
                logger.error(`[dashboard] rollback restart launch failed: ${error instanceof Error ? error.message : error}`);
              } finally {
                resolveLaunch();
              }
            };
            res.once('finish', launch);
            res.once('close', launch);
            try {
              jsonRes(res, 202, {
                ok: true,
                oldVersion,
                newVersion,
                changed: true,
                manager: installPlan?.manager ?? 'binary',
                operation: 'rollback',
              });
            } finally {
              if (res.destroyed || res.writableFinished) launch();
            }
          });
        }, { maxWaitMs: 2_000 });

        if (blockedByRestart) return jsonRes(res, 409, { ok: false, error: 'restart_in_flight' });
        if (invalidRollbackTarget) return jsonRes(res, 409, { ok: false, error: 'not_rollback_target' });
        if (installedVersionMismatch) {
          return jsonRes(res, 500, {
            ok: false,
            error: 'install_version_mismatch',
            expectedVersion: targetVersion,
            actualVersion: installedVersionMismatch,
          });
        }
        if (restartIntentError) {
          return jsonRes(res, 500, { ok: false, error: 'restart_intent_failed', detail: restartIntentError });
        }
        return;
      } catch (error) {
        if (leaseId && !clearRestartLeaseLocked(leaseId)) {
          logger.warn('[dashboard] rollback lease cleanup deferred because the update lock is busy');
        }
        if (!acquired && error instanceof FileLockTimeoutError) return jsonRes(res, 409, { ok: false, error: 'update_in_flight' });
        if (!res.headersSent) {
          return jsonRes(res, 500, {
            ok: false,
            error: 'install_failed',
            detail: error instanceof Error ? error.message : String(error),
          });
        }
        logger.error(`[dashboard] rollback failed after response: ${error instanceof Error ? error.message : error}`);
        return;
      } finally {
        updateInFlight = false;
        binaryUpdateProgress = undefined;
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/update/restart') {
      // owner-only：重启会打断 owner 正在跑的所有会话。
      if (!legacyAuthed) return jsonRes(res, 401, { ok: false, error: 'unauthorized' });
      if (updateInFlight || updateOperations.isRunning) return jsonRes(res, 409, { ok: false, error: 'update_in_flight' });
      restoreSourceReleaseInstall();
      // (pm2 shutdown-capability preflight removed with the fleet pm2→supervisor
      // migration: the supervisor has no "bootstrap-shutdown-protocol" policy to
      // probe. A restart failure surfaces through the detached child's own error
      // path.)
      let body: Record<string, unknown> = {};
      try {
        const parsed = await readJsonBody(req);
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
      } catch { /* empty / bad body → plain restart */ }
      const upd = body.update && typeof body.update === 'object' ? body.update as Record<string, unknown> : null;
      // Resolve the local-dev restart target BEFORE claiming the lease so a
      // fail-closed drift check can't leave a dangling lease. Prefer the plan a
      // preceding /api/update/run pinned (dir + post-build HEAD); a plain manual
      // restart (no pending plan) resolves the wrapper live. Verify the target's
      // dist/cli.js exists and — for a pinned plan — that HEAD hasn't moved since
      // the build; on drift/absence fail closed rather than restart the wrong tree.
      let localDevRestartError: { status: number; body: Record<string, unknown> } | undefined;
      let localDevTarget: string | undefined;
      if (isLocalDevInstall() && !pendingBinaryRestart) {
        const pinned = pendingLocalDevRestart;
        pendingLocalDevRestart = undefined; // consume regardless of outcome
        const decision = resolveLocalDevRestartTarget(pinned, resolveLocalDevCheckoutDir(), {
          cliEntryExists: (dir) => existsSync(botmuxCliEntryAt(dir)),
          headOf: (dir) => gitHeadSha(dir),
        });
        if (decision.action === 'fail') {
          localDevRestartError = { status: 409, body: { ok: false, error: decision.reason, dir: decision.dir } };
        } else if (decision.action === 'restart') {
          localDevTarget = decision.dir;
        } else {
          localDevTarget = undefined; // fallback-running-root
        }
      }
      if (localDevRestartError) return jsonRes(res, localDevRestartError.status, localDevRestartError.body);
      let acquired = false;
      let leaseId: string | null = null;
      let activePackageRoot: string | undefined;
      let binaryRestartTarget: string | undefined;
      let shouldLaunch = false;
      try {
        await withFileLock(globalInstallUpdateLockTarget(), async () => {
          acquired = true;
          // Re-check inside the lock: the entry guard runs before the request
          // body is read, and a slow body can let an async update reserve the
          // operation in between. Claiming the lease here would make that update
          // fail with restart_in_flight without installing. Both checks and the
          // lease claim below run synchronously in this callback, so the
          // reservation cannot interleave.
          if (updateInFlight || updateOperations.isRunning) {
            jsonRes(res, 409, { ok: false, error: 'update_in_flight' });
            return;
          }
          if (pendingBinaryRestart) {
            try {
              const verifiedVersion = verifyBinaryRestartTarget(pendingBinaryRestart);
              if (verifiedVersion !== pendingBinaryRestart.version) {
                pendingBinaryRestart = { target: pendingBinaryRestart.target, version: verifiedVersion };
              }
              binaryRestartTarget = pendingBinaryRestart.target;
            } catch (error) {
              jsonRes(res, 409, {
                ok: false,
                error: 'binary_restart_target_changed',
                detail: error instanceof Error ? error.message : String(error),
              });
              return;
            }
          }
          const claimed = claimRestartLease();
          if (!claimed) {
            jsonRes(res, 202, { ok: true, alreadyScheduled: true });
            return;
          }
          leaseId = claimed;
          try {
            if (upd && typeof upd.oldVersion === 'string' && typeof upd.newVersion === 'string' && upd.oldVersion !== upd.newVersion) {
              writeRestartIntent({ kind: 'update', oldVersion: upd.oldVersion, newVersion: upd.newVersion, at: new Date().toISOString() });
            } else {
              writeManualIntentIfAbsent();
            }
          } catch (error) {
            clearRestartLease(leaseId);
            leaseId = null;
            jsonRes(res, 500, {
              ok: false,
              error: 'restart_intent_failed',
              detail: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          // Local-dev restarts from the target resolved above (pinned build's
          // checkout, verified present + at the built HEAD); undefined falls back
          // to this dashboard process's own cli.js via spawnDetachedRestart.
          if (isLocalDevInstall()) {
            activePackageRoot = localDevTarget;
          } else {
            activePackageRoot = (lastSuccessfulUpdatePlan ?? tryResolveGlobalInstallPlan())?.activePackageRoot;
          }
          // Send acknowledgement while holding the lock, then release immediately.
          // The lease itself prevents concurrent restarts — no need to hold the
          // lock across the network round-trip waiting for res.finish.
          jsonRes(res, 202, { ok: true });
          shouldLaunch = true;
        }, { maxWaitMs: 2_000 });
      } catch (error) {
        if (!acquired && error instanceof FileLockTimeoutError) return jsonRes(res, 409, { ok: false, error: 'update_in_flight' });
        throw error;
      }
      // Spawn the detached driver after the lock is released. The lease guards
      // against double-restart; if launch fails we clear the lease so a retry
      // can succeed.
      if (shouldLaunch && leaseId) {
        const launch = () => {
          try {
            const child = spawnDetachedRestart('dashboard', activePackageRoot, leaseId!, binaryRestartTarget);
            if (!child.pid) throw new Error('restart driver did not start');
          } catch (error) {
            if (!clearRestartLeaseLocked(leaseId!)) {
              logger.warn('[dashboard] restart lease cleanup deferred because the update lock is busy');
            }
            logger.error(`[dashboard] restart launch failed: ${error instanceof Error ? error.message : error}`);
          }
        };
        if (res.destroyed || res.writableFinished) {
          launch();
        } else {
          res.once('finish', launch);
          res.once('close', launch);
        }
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/skills') {
      return jsonRes(res, 200, dashboardSkillsPayload());
    }

    // Batch skill removal. POST /api/skills/remove is the canonical route the
    // dashboard UI calls: the payload (names[], force) must travel in the body,
    // and DELETE bodies are dropped by the platform dashboard proxy (it assumes
    // DELETE carries no body, forwards content-length but never pipes the bytes,
    // so readJsonBody hangs until the outer gateway returns 504). DELETE
    // /api/skills stays as an alias for direct/scripted callers.
    if ((req.method === 'DELETE' && url.pathname === '/api/skills')
      || (req.method === 'POST' && url.pathname === '/api/skills/remove')) {
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
      const rawNames = Array.isArray(body.names) ? body.names : [];
      if (rawNames.some(name => typeof name !== 'string')) return jsonRes(res, 400, { ok: false, error: 'invalid_skill_names' });
      const names = [...new Set((rawNames as string[]).map(name => name.trim()).filter(Boolean))];
      if (names.length === 0) return jsonRes(res, 400, { ok: false, error: 'skills_required' });
      if (names.length > 500) return jsonRes(res, 400, { ok: false, error: 'too_many_skills' });
      const registrySkills = readSkillRegistry().skills;
      const missing = names.filter(name => !registrySkills[name]);
      if (missing.length > 0) return jsonRes(res, 400, { ok: false, error: 'skill_not_installed', missing });

      const referencesBySkill = await dashboardSkillReferencesMany(names);
      const references = names.map(name => ({ name, refs: referencesBySkill.get(name) ?? { bots: [], packs: [] } }));
      const affectedSkills = references
        .filter(item => item.refs.bots.length > 0 || item.refs.packs.length > 0)
        .map(item => ({
          name: item.name,
          affectedBots: item.refs.bots,
          affectedPacks: item.refs.packs,
        }));
      if (body.force !== true && affectedSkills.length > 0) {
        return jsonRes(res, 409, {
          ok: false,
          error: 'skills_in_use',
          affectedSkills,
        });
      }

      const result = removeInstalledSkills(names);
      if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.reason, missing: result.missing });
      return jsonRes(res, 200, { ok: true, removed: result.removed, affectedSkills });
    }

    if (req.method === 'PUT' && url.pathname === '/api/skills/global') {
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
      if (!('trustProjectSkills' in body) && !('delivery' in body)) return jsonRes(res, 400, { ok: false, error: 'empty_patch' });
      const patch: NonNullable<ReturnType<typeof readGlobalConfig>['skills']> = {};
      if ('trustProjectSkills' in body) {
        const raw = body.trustProjectSkills;
        const trustProjectSkills = raw === 'trusted' ? 'all' : raw;
        if (trustProjectSkills !== 'off' && trustProjectSkills !== 'all') {
          return jsonRes(res, 400, { ok: false, error: 'invalid_trustProjectSkills' });
        }
        patch.trustProjectSkills = trustProjectSkills;
      }
      if ('delivery' in body) {
        const delivery = body.delivery;
        if (delivery !== 'auto' && delivery !== 'prompt' && delivery !== 'native') {
          return jsonRes(res, 400, { ok: false, error: 'invalid_delivery' });
        }
        patch.delivery = delivery;
      }
      await runDurableConfigMutation({
        scope: 'global',
        path: globalConfigPath(),
        mutation: async _boundPath => {
          invalidateGlobalConfigCache();
          // Merge the patch over the latest on-disk skills block inside the
          // global lock; concurrent updates to trustProjectSkills/delivery
          // (or another subkey) must not drop each other (#5997).
          updateGlobalConfigBlock('skills', (currentSkills) => ({
            ...(currentSkills && typeof currentSkills === 'object' && !Array.isArray(currentSkills)
              ? currentSkills as Record<string, unknown>
              : {}),
            ...patch,
          }));
        },
      });
      return jsonRes(res, 200, { ok: true, ...dashboardSkillsPayload() });
    }

    if (req.method === 'POST' && url.pathname === '/api/skills/discover') {
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
      try {
        const discoverRequest = parseDashboardSkillInstallRequest(body);
        const discovery = await discoverDashboardSkills(discoverRequest);
        return jsonRes(res, 200, { ok: true, discovery });
      } catch (err: any) {
        return jsonRes(res, 400, { ok: false, error: redactGitUrlCredentials(err?.message ?? String(err)) });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/skills/install') {
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
      try {
        const installRequest = parseDashboardSkillInstallRequest(body);
        const job = startSkillJob('install', () => installDashboardSkill(installRequest));
        return jsonRes(res, 202, { ok: true, job: publicSkillJob(job) });
      } catch (err: any) {
        return jsonRes(res, 400, { ok: false, error: redactGitUrlCredentials(err?.message ?? String(err)) });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/skills/install-local-links') {
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const sources = parseInstallLocalLinksSources(parsed);
      if (sources.length === 0) return jsonRes(res, 400, { ok: false, error: 'sources_required' });
      if (sources.length > MAX_LOCAL_LINK_SOURCES) return jsonRes(res, 400, { ok: false, error: 'too_many_sources' });
      const mode = parseInstallLocalLinksMode(parsed);
      if (mode === 'copy') {
        // Recursive copies use fs/promises inside the job; the HTTP request and
        // Dashboard event loop stay responsive while the frontend polls it.
        const job = startSkillJob('install', () => installLocalSkillCopiesAsync(sources));
        return jsonRes(res, 202, { ok: true, job: publicSkillJob(job) });
      }
      try {
        const skills = installLocalSkillLinks(sources);
        // Frontend re-fetches /api/skills (refresh()) after success, so we keep
        // the response lean — no need to spread a full dashboardSkillsPayload()
        // (which would re-run the native-skill discovery scan a second time).
        return jsonRes(res, 200, { ok: true, installed: skills.map(sanitizeSkillForDashboard) });
      } catch (err: any) {
        return jsonRes(res, 400, { ok: false, error: redactGitUrlCredentials(err?.message ?? String(err)) });
      }
    }

    let mSkillJob: RegExpMatchArray | null;
    if (req.method === 'GET' && (mSkillJob = url.pathname.match(/^\/api\/skills\/jobs\/([^/]+)$/))) {
      const job = skillJobs.get(decodeURIComponent(mSkillJob[1]));
      if (!job) return jsonRes(res, 404, { ok: false, error: 'job_not_found' });
      return jsonRes(res, 200, { ok: true, job: publicSkillJob(job) });
    }

    let mSkillContent: RegExpMatchArray | null;
    if ((req.method === 'GET' || req.method === 'PUT')
      && (mSkillContent = url.pathname.match(/^\/api\/skills\/([^/]+)\/content$/))) {
      let name: string;
      try {
        name = decodeURIComponent(mSkillContent[1]);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'invalid_skill_name' });
      }
      if (req.method === 'GET') {
        const result = readInstalledSkillContent(name);
        if (!result.ok) {
          const status = result.error === 'skill_not_installed'
            || result.error === 'skill_root_missing'
            || result.error === 'skill_entrypoint_missing'
            ? 404
            : result.error === 'skill_content_too_large'
              ? 413
              : result.error === 'skill_entrypoint_outside_root'
                ? 403
                : 400;
          return jsonRes(res, status, result);
        }
        return jsonRes(res, 200, {
          ...result,
          skill: sanitizeSkillForDashboard(result.skill),
        });
      }

      let parsed: unknown;
      try {
        // Envelope cap accounts for JSON escaping overhead above the decoded
        // 256 KiB content limit (see MAX_SKILL_CONTENT_REQUEST_BYTES).
        parsed = await readJsonBody(req, MAX_SKILL_CONTENT_REQUEST_BYTES);
      } catch (err) {
        if (err instanceof DashboardJsonBodyTooLargeError) {
          return jsonRes(res, 413, { ok: false, error: 'skill_content_too_large', maxBytes: MAX_SKILL_CONTENT_BYTES });
        }
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
      const result = saveInstalledSkillContent(name, {
        content: body.content,
        expectedRevision: body.expectedRevision,
      });
      if (!result.ok) {
        const status = result.error === 'skill_not_installed'
          || result.error === 'skill_root_missing'
          || result.error === 'skill_entrypoint_missing'
          ? 404
          : result.error === 'skill_content_conflict'
            ? 409
            : result.error === 'skill_content_too_large'
              ? 413
              : result.error === 'bundled_read_only'
                || result.error === 'file_not_writable'
                || result.error === 'skill_entrypoint_outside_root'
                ? 403
                : 400;
        return jsonRes(res, status, {
          ...result,
          ...(result.skill ? { skill: sanitizeSkillForDashboard(result.skill) } : {}),
        });
      }
      return jsonRes(res, 200, {
        ...result,
        skill: sanitizeSkillForDashboard(result.skill),
      });
    }

    let mSkillUpdate: RegExpMatchArray | null;
    if (req.method === 'POST' && (mSkillUpdate = url.pathname.match(/^\/api\/skills\/([^/]+)\/update$/))) {
      const name = decodeURIComponent(mSkillUpdate[1]);
      if (!readSkillRegistry().skills[name]) return jsonRes(res, 400, { ok: false, error: 'skill_not_installed' });
      const job = startSkillJob('update', async () => {
        const r = await updateInstalledSkillAsync(name);
        if (!r.ok) throw new Error(r.reason);
        return r.skill;
      });
      return jsonRes(res, 202, { ok: true, job: publicSkillJob(job) });
    }

    let mSkillDelete: RegExpMatchArray | null;
    if (req.method === 'DELETE' && (mSkillDelete = url.pathname.match(/^\/api\/skills\/([^/]+)$/))) {
      const name = decodeURIComponent(mSkillDelete[1]);
      const force = url.searchParams.get('force') === '1';
      if (!readSkillRegistry().skills[name]) return jsonRes(res, 400, { ok: false, error: 'skill_not_installed' });
      const refs = await dashboardSkillReferences(name);
      if (!force && (refs.bots.length > 0 || refs.packs.length > 0)) {
        return jsonRes(res, 409, {
          ok: false,
          error: 'skill_in_use',
          affectedBots: refs.bots,
          affectedPacks: refs.packs,
        });
      }
      const r = removeInstalledSkill(name);
      if (!r.ok) return jsonRes(res, 400, { ok: false, error: r.reason });
      return jsonRes(res, 200, {
        ok: true,
        affectedBots: refs.bots,
        affectedPacks: refs.packs,
        ...dashboardSkillsPayload(),
      });
    }

    // --- Skill pack CRUD ---------------------------------------------------

    if (req.method === 'GET' && url.pathname === '/api/skill-packs') {
      const registrySkills = readSkillRegistry().skills;
      const bots = loadBotConfigsSafe();
      const packs = enrichPacksForDashboard(
        listSkillPacks(),
        registrySkills,
        (packId) => botsReferencingPack(packId, bots),
      );
      return jsonRes(res, 200, { ok: true, packs });
    }

    if (req.method === 'POST' && url.pathname === '/api/skill-packs') {
      let body: unknown;
      try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      try {
        const input = parsePackInput(body);
        const pack = createSkillPack(input);
        return jsonRes(res, 201, { ok: true, pack });
      } catch (err) {
        return jsonRes(res, packErrorStatus(err), packErrorBody(err));
      }
    }

    let mPack: RegExpMatchArray | null;
    if (req.method === 'GET' && (mPack = url.pathname.match(/^\/api\/skill-packs\/([^/]+)$/))) {
      const id = decodeURIComponent(mPack[1]);
      const pack = getSkillPack(id);
      if (!pack) return jsonRes(res, 404, { ok: false, error: 'SKILL_PACK_NOT_FOUND' });
      const registrySkills = readSkillRegistry().skills;
      const bots = loadBotConfigsSafe();
      return jsonRes(res, 200, {
        ok: true,
        pack: enrichPackForDashboard(pack, registrySkills, botsReferencingPack(pack.id, bots)),
      });
    }

    if (req.method === 'PUT' && (mPack = url.pathname.match(/^\/api\/skill-packs\/([^/]+)$/))) {
      const id = decodeURIComponent(mPack[1]);
      let body: unknown;
      try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      try {
        const input = parsePackUpdate(body);
        const pack = updateSkillPack(id, input);
        return jsonRes(res, 200, { ok: true, pack });
      } catch (err) {
        return jsonRes(res, packErrorStatus(err), packErrorBody(err));
      }
    }

    if (req.method === 'DELETE' && (mPack = url.pathname.match(/^\/api\/skill-packs\/([^/]+)$/))) {
      const id = decodeURIComponent(mPack[1]);
      const force = url.searchParams.get('force') === '1';
      const pack = getSkillPack(id);
      if (!pack) return jsonRes(res, 404, { ok: false, error: 'SKILL_PACK_NOT_FOUND' });
      const refs = botsReferencingPack(id, loadBotConfigsSafe());
      if (!force && refs.length > 0) {
        return jsonRes(res, 409, { ok: false, error: 'SKILL_PACK_IN_USE', references: refs });
      }
      try {
        deleteSkillPack(id);
        return jsonRes(res, 200, { ok: true, references: refs });
      } catch (err) {
        return jsonRes(res, packErrorStatus(err), packErrorBody(err));
      }
    }

    if (req.method === 'POST' && (mPack = url.pathname.match(/^\/api\/skill-packs\/([^/]+)\/clone$/))) {
      const id = decodeURIComponent(mPack[1]);
      let body: unknown;
      try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const newId = typeof (body as any)?.id === 'string' ? (body as any).id.trim() : '';
      if (!newId) return jsonRes(res, 400, { ok: false, error: 'id_required' });
      try {
        const pack = cloneSkillPack(id, newId);
        return jsonRes(res, 201, { ok: true, pack });
      } catch (err) {
        return jsonRes(res, packErrorStatus(err), packErrorBody(err));
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/whiteboards') {
      return jsonRes(res, 200, { enabled: whiteboardEnabled(), whiteboards: listWhiteboards() });
    }
    const mWhiteboard = url.pathname.match(/^\/api\/whiteboards\/([^/]+)$/);
    if (req.method === 'GET' && mWhiteboard) {
      try {
        const id = decodeURIComponent(mWhiteboard[1]);
        return jsonRes(res, 200, { enabled: whiteboardEnabled(), id, content: readWhiteboard(id, { allowDisabled: true }) });
      } catch (err: any) {
        return jsonRes(res, 404, { ok: false, error: err?.message ?? 'whiteboard_not_found' });
      }
    }
    if (req.method === 'DELETE' && mWhiteboard) {
      try {
        const id = decodeURIComponent(mWhiteboard[1]);
        return jsonRes(res, 200, await deleteWhiteboard(id));
      } catch (err: any) {
        return jsonRes(res, 400, { ok: false, error: err?.message ?? 'whiteboard_delete_failed' });
      }
    }

    // ─── Customization center (built-in prompt/skill overrides) ──────────────
    // GET is a public read (overview only, no secrets); all mutations are
    // owner-gated (not on PUBLIC_READ_PATHS → decideDashboardAuth 401s guests).
    // `?scope=wecom` is a WeCom surface: host admin only, writes CSRF-checked —
    // the same test the `/api/wecom/*` routes apply above. The Feishu scope
    // never consults it.
    if (await handleCustomizationApi(req, res, url, {
      wecomHostAdmin: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
      wecomCsrfValid: () => Boolean(requestIdentity && enforceControlCsrf(req, res, requestIdentity)),
    })) {
      return;
    }

    if (await handleConnectorApi(req, res, url)) {
      return;
    }

    // ─── 决策看板（管家 bot 的 daemon 是唯一写入方）──────────────────────────────
    if (await handleDecisionBoardApi(req, res, url, {
      identity: requestIdentity,
      canManageHost: authed,
      proxyToDaemon,
      readJsonBody,
      bots: () => {
        const online = new Map(registry.list().map(d => [d.larkAppId, d.botName] as const));
        const configs = monitorBotConfigs();
        const nameOf = dashboardBotNameLookup(configs);
        return configs.map(cfg => ({
          larkAppId: cfg.larkAppId,
          botName: nameOf(cfg.larkAppId) || cfg.larkAppId,
          ...(cfg.steward ? { steward: cfg.steward } : {}),
          online: online.has(cfg.larkAppId),
        }));
      },
    })) {
      return;
    }

    // ─── Bot 任务分配（实时状态 / 分配记录 / 无副作用试算推荐）──────────────────
    // 不在 PUBLIC_READ_PATHS ⟹ 未认证已被 401；handler 内另要求 canManageHost。
    if (await handleTaskRoutingApi(req, res, url, {
      canManageHost: authed,
      dataDir: config.session.dataDir,
      readJsonBody,
      serviceDeps: {
        loadConfigs: monitorBotConfigs,
      },
    })) {
      return;
    }

    // ─── Super-Agent（全局单入口工单、订阅锚点与路由审计）───────────────────────
    if (await handleSuperAgentApi(req, res, url, {
      canManageHost: authed,
      dataDir: config.session.dataDir,
      readJsonBody,
      bots: () => {
        const online = new Map(registry.list().map(d => [d.larkAppId, d.botName] as const));
        const configs = monitorBotConfigs();
        const nameOf = dashboardBotNameLookup(configs);
        return configs.map(cfg => ({
          larkAppId: cfg.larkAppId,
          botName: nameOf(cfg.larkAppId) || cfg.larkAppId,
          online: online.has(cfg.larkAppId),
          brand: cfg.brand ?? 'feishu',
          superAgent: cfg.superAgent ?? null,
        }));
      },
      resolveMessagePreview: async (appId, chatId, messageId) => {
        const cacheKey = `${appId}:${messageId}`;
        if (superAgentMessagePreviewCache.has(cacheKey)) {
          return superAgentMessagePreviewCache.get(cacheKey) ?? undefined;
        }
        try {
          const upstream = await proxyToDaemon(
            appId,
            `/api/groups/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
            { method: 'GET' },
          );
          if (!upstream.ok) {
            if (upstream.status === 404 || upstream.status === 409) {
              cacheSuperAgentMessagePreview(cacheKey, null);
            }
            return undefined;
          }
          const body = await upstream.json().catch(() => null) as {
            ok?: boolean;
            deleted?: boolean;
            msgType?: string | null;
            text?: string | null;
          } | null;
          if (!body?.ok) return undefined;
          let preview: string;
          if (body.deleted) {
            preview = '（消息已撤回）';
          } else if (typeof body.text === 'string' && body.text.trim()) {
            const clean = body.text
              .replace(/@_user_\d+\s*/g, '')
              .replace(/\s+/g, ' ')
              .trim();
            preview = clean ? (clean.length > 120 ? `${clean.slice(0, 119)}…` : clean) : '[消息]';
          } else {
            const typeMap: Record<string, string> = {
              image: '[图片消息]',
              post: '[图文消息]',
              file: '[文件消息]',
              media: '[视频消息]',
              audio: '[语音消息]',
              interactive: '[卡片消息]',
              sticker: '[表情消息]',
              merge_forward: '[合并转发消息]',
            };
            preview = (body.msgType && typeMap[body.msgType]) || '[消息]';
          }
          cacheSuperAgentMessagePreview(cacheKey, preview);
          return preview;
        } catch {
          return undefined;
        }
      },
      forwardExternalInbound: async (appId, payload) => {
        const upstream = await proxyToDaemon(appId, SUPERAGENT_EXTERNAL_INBOUND_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15_000),
        });
        const body = await upstream.json().catch(() => ({ ok: false, error: `http_${upstream.status}` })) as Record<string, unknown>;
        return { ok: upstream.ok && body.ok === true, status: upstream.status, body };
      },
    })) {
      return;
    }

    // ─── Agent 配置模板（agents.json）─────────────────────────────────────────
    // 不在 PUBLIC_READ_PATHS ⟹ 未认证已被 401；写操作在 handler 内另要 canManageHost。
    if (await handleAgentProfilesApi(req, res, url, {
      canManageHost: authed,
      knownBotIds: () => new Set(monitorBotConfigs().map(bot => bot.larkAppId)),
    })) {
      return;
    }

    // Federation SPOKE endpoints (owner actions) — token-gated above.
    if (await handleFederationSpokeApi(req, res, url, { createTeamGroup, transferTeamGroupOwner, liveBots })) {
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/trigger') {
      return handleDashboardTriggerApi(
        req,
        res,
        { proxyToDaemon, ...(triggerPeerRouter ? { peerRouter: triggerPeerRouter } : {}) },
        allowOwnerActor,
      );
    }

    if (await handleLocalHostedEnrollmentRoute(req, res, url, {
      hostAdmin: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
      csrfValid: () => Boolean(requestIdentity && enforceControlCsrf(req, res, requestIdentity)),
      apply: request => hostedEnrollment.apply(request),
    })) return;

    if (await handleLocalHostedRevertDirectRoute(req, res, url, {
      hostAdmin: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
      csrfValid: () => Boolean(requestIdentity && enforceControlCsrf(req, res, requestIdentity)),
      revert: request => hostedEnrollment.revertToDirect(request),
    })) return;

    // CLI 下拉选项 (id=选择键 + 展示名), 单一事实源在 cli-selection.CLI_SELECT_OPTIONS,
    // 含 aiden×claude / aiden×codex 网关项——前端打开"添加机器人"表单时拉取填充下拉.
    // id 既可能是普通 cliId, 也可能是 'aiden-x-claude' 这类选择键, 由 resolveCliSelection 解析.
    if (req.method === 'GET' && url.pathname === '/api/cli-options') {
      // `webSession` 是「开放平台登录态」实时探测: sessionStatus() 一路走到
      // inspectCachedFeishuOpenPlatformSession(), 对飞书做一次真实网络往返
      // (MEASURED: 1004 / 1091 / 2530ms; 端点 p50 1282ms / max 4402ms)。而同一
      // 个 handler 里真正要算的东西只要 13ms (39 个 CLI 的 checkCliAvailability
      // 12ms + staticModelChoices 1ms)——99% 的时间花在那一次外网调用上。
      //
      // 只有「添加机器人」弹窗消费它 (bot-onboarding.tsx 用来决定 reuse/qr 登录
      // 模式并展示"将使用 …"账号)。Bot 配置页的 CliOptionsState (bot-defaults.ts)
      // 类型里根本没有这个字段——付了 1-4s 的钱, 拿到就丢, 首屏白等。
      //
      // ⚠️ 兼容性决定了这里为什么是 opt-OUT 而不是 opt-IN:
      // 路由 chunk 带 `immutable` 长缓存, 而 stale-chunk 自愈只在**动态 import
      // 失败**时触发 —— dashboard 重启后, 已经加载好的旧 Bot 配置 chunk 会继续
      // 活着并请求**裸** `/api/cli-options`。若裸端点默认不再探测, 旧 chunk 会在
      // `body?.webSession?.status === 'ready'` 处把「字段缺席」判成 scan_required,
      // 把登录态明明正常的用户**推去扫码**。新增 `not_probed` 状态也救不了它
      // (旧代码不认识新状态)。
      // 所以: 裸端点**保留旧语义**(照旧探测), 新的 Bot 配置页显式带
      // `?probe=none` 走快路径。旧配置页最坏只是慢一次, 没有功能退化。
      const probe = url.searchParams.get('probe');
      const webSession = probe === 'none' ? undefined : await botOnboarding.sessionStatus();
      const platformBindings = readPlatformBindings();
      const primaryPlatform = readPlatformBinding() ?? platformBindings[0];
      const platformBinding = {
        bound: platformBindings.length > 0,
        ...(primaryPlatform ? {
          platformUrl: primaryPlatform.platformUrl,
          machineId: primaryPlatform.machineId,
          ...(primaryPlatform.name ? { machineName: primaryPlatform.name } : {}),
        } : {}),
        bindingsCount: platformBindings.length,
      };
      return jsonRes(res, 200, {
        options: CLI_SELECT_OPTIONS.map((o) => {
          // Keep the all-options scan shell-free so opening the form remains
          // instant even when most of the 20+ CLIs are absent. The selected
          // option is checked again with shell/rc resolution on submit/save.
          const availability = preliminaryCliAvailability({
            cliId: o.cliId,
            wrapperCli: o.wrapperCli,
            cliLaunchMode: o.cliLaunchMode,
          });
          // 静态模型候选（shell-free）：live 不可用时的兜底；live 成功时由
          // /api/cli-options/models 返回 runtime 权威目录。staticModelChoices 自身 fail-soft，
          // 这里再包一层 try/catch 兜底，保证选项列表永不因模型目录异常而整包失败。
          let modelChoices: string[] = [];
          try {
            modelChoices = [...staticModelChoices(o.key)];
          } catch {
            modelChoices = [];
          }
          return {
            id: o.key,
            label: o.label,
            available: availability.available,
            availabilityStatus: availability.status,
            command: availability.command,
            ...(o.wrapperCli ? { wrapperCli: o.wrapperCli } : {}),
            searchTerms: CLI_ALIASES[o.cliId],
            availabilityReason: availability.reason,
            ...(o.cliLaunchMode ? { cliLaunchMode: o.cliLaunchMode } : {}),
            modelChoices,
            // ttadk 网关项: 前端据此把模型框默认成 glm-5.1 并挂候选下拉; CoCo 不接受 -m.
            ...(isTtadkWrapper(o.wrapperCli)
              ? { gateway: 'ttadk' as const, acceptsModel: ttadkAcceptsModel(o.wrapperCli) }
              : {}),
          };
        }),
        // ttadk 模型默认值 + 候选 (单一事实源在 cli-selection), 供前端模型框使用.
        ttadkModelDefault: TTADK_DEFAULT_MODEL,
        ttadkModelSuggestions: TTADK_MODEL_SUGGESTIONS,
        canCreateWecomBot: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
        suggestedAppName: botOnboarding.suggestedAppName(),
        platformBinding,
        // 未探测时整个字段缺席 (而不是 webSession: undefined)——JSON 里两者都不
        // 出现, 但显式写清意图: 调用方拿不到就该自己带 ?probe=session 再要一次,
        // 不会把「没探测」误读成「探测结果是未登录」而把用户推去扫码。
        ...(webSession ? { webSession } : {}),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/open-platform/apps') {
      if (!authed) return jsonRes(res, 403, { ok: false, error: 'host_management_required' });
      // Cached Web session only: this endpoint never triggers a hidden QR flow.
      return jsonRes(res, 200, await botOnboarding.listExistingApps());
    }

    if (req.method === 'GET' && url.pathname === '/api/cli-options/availability') {
      const key = (url.searchParams.get('key') ?? '').trim();
      if (!isKnownSelectionKey(key)) {
        return jsonRes(res, 400, { ok: false, error: 'unknown_selection_key' });
      }
      const appId = url.searchParams.get('bot')?.trim() || undefined;
      // #4242：独立 __dashboard 进程内存注册表为空，统一走磁盘 bots.json 优先的
      // 解析器（apiOnly 内存权威、普通 Bot 磁盘新鲜配置优先、失败 fail-soft）。
      const botConfig = resolveDashboardProbeBotConfig(appId);
      // #4518 契约：显式 ?bot= 解析不到时 404，而不是回退宿主探测。
      if (appId && !botConfig) return jsonRes(res, 404, { ok: false, error: 'bot_not_found' });
      // 无 ?bot= 的宿主探测在路由边界叠入全局 sessionEnv（#4242）；指定 Bot 时
      // 由 modelCatalogProbeContext 的 Bot 路径自行组合全局+Bot 叠层。
      const probeBaseEnv = appId ? process.env : dashboardHostProbeBaseEnv(process.env);
      const refresh = url.searchParams.get('refresh') === '1';
      const response = await cliAvailabilityResponse(key, botConfig, probeBaseEnv, undefined, undefined, { refresh });
      return jsonRes(res, response.statusCode, response.body);
    }

    // On-demand 模型探测：只探测当前选中的单个 CLI（用户在模型下拉旁点「刷新」时），
    // 不做全量扫描——20+ CLI 各自 shell out 会让表单打开即卡。静态候选已随
    // /api/cli-options 的 modelChoices 字段下发；本端点 live 成功时只返回 live，
    // 探测失败或为空时才回退静态候选。
    if (req.method === 'GET' && url.pathname === '/api/cli-options/models') {
      const key = (url.searchParams.get('key') ?? '').trim();
      if (!isKnownSelectionKey(key)) {
        return jsonRes(res, 400, { ok: false, error: 'unknown_selection_key' });
      }
      const appId = url.searchParams.get('bot')?.trim() || undefined;
      const botConfig = resolveDashboardProbeBotConfig(appId);
      if (appId && !botConfig) return jsonRes(res, 404, { ok: false, error: 'bot_not_found' });
      const probeBaseEnv = appId ? process.env : dashboardHostProbeBaseEnv(process.env);
      const probeContext = modelCatalogProbeContext(key, botConfig, probeBaseEnv);
      const resolveExecutable = createDashboardExecutableResolver(probeContext.probeEnv ?? process.env);
      const body = await buildModelChoicesResponse(key, dashboardModelCatalogProbeOptions(probeContext, {
        ...(probeContext.wrapperCli && probeContext.canProbe ? {
          capabilitiesDetector: () => loadCodexServiceTierCatalog({
            cliBin: probeContext.runtimeExecutable!, env: probeContext.probeEnv,
            wrapperCli: probeContext.wrapperCli, model: probeContext.model,
          }),
        } : {}),
        resolveExecutable,
        canProbe: probeContext.canProbe,
        supportsModelDiscovery: requestedCliId => {
          // Capability fields are static for a CLI. An absolute placeholder
          // keeps even eager constructors (for example pi) from resolving the
          // real command before this preflight has proved discovery is needed.
          const adapter = createCliAdapterSync(requestedCliId, '/__botmux_model_capability_probe__');
          return Boolean(adapter.detectModelCapabilities || adapter.detectModels);
        },
        adapterFactory: async (requestedCliId, pathOverride) => {
          const command = pathOverride ?? rawCliExecutable(requestedCliId);
          return createCliAdapterSync(
            requestedCliId,
            command ? await resolveExecutable(command) : undefined,
            { configDir: probeContext.configDir },
          );
        },
      }));
      return jsonRes(res, 200, body);
    }

    if (req.method === 'POST' && url.pathname === '/api/bot-onboarding/start') {
      const MAX_ONBOARDING_BODY_BYTES = 64 * 1024;
      let parsed: {
        platform?: unknown;
        appName?: unknown;
        cloneSourceAppId?: unknown;
        registrationMode?: unknown;
        appSource?: unknown;
        existingAppId?: unknown;
        accessMode?: unknown;
        sessionMode?: unknown;
        expectedIdentity?: unknown;
        cliId?: unknown;
        workingDir?: unknown;
        dirMode?: unknown;
        model?: unknown;
        autoAvoidApproval?: unknown;
        requireCriticalScopesBeforeActivation?: unknown;
        brand?: unknown;
        appId?: unknown;
        appSecret?: unknown;
        owner?: unknown;
        allowedUsers?: unknown;
      };
      try {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const c of req) {
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
          totalBytes += buf.length;
          if (totalBytes > MAX_ONBOARDING_BODY_BYTES) {
            return jsonRes(res, 413, { ok: false, error: 'payload_too_large', message: '请求体过大。' });
          }
          chunks.push(buf);
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      if (parsed.platform === 'wecom') {
        if (!legacyAuthed || requestIdentity?.kind !== 'legacy-dashboard') return jsonRes(res, 403, { ok: false, error: 'wecom_host_admin_required' });
        // Same CSRF requirement as the `wecom-` job routes above; the Feishu
        // branch of this shared route keeps its original gate.
        if (!enforceControlCsrf(req, res, requestIdentity)) return;
        try {
          const job = await wecom.startOnboarding(parsed as Record<string, unknown>, requestIdentity);
          return jsonRes(res, 202, { job });
        } catch (error) {
          const code = error instanceof Error && /^wecom_[a-z_]+$/.test(error.message) ? error.message : 'wecom_invalid_onboarding';
          return jsonRes(res, 400, { ok: false, error: code });
        }
      }
      if (parsed.platform !== undefined && parsed.platform !== 'lark' && parsed.platform !== 'feishu') {
        return jsonRes(res, 400, { ok: false, error: 'invalid_platform' });
      }
      try {
        assertBotsJsonValidOrAbsent(BOTS_JSON_PATH);
      } catch (err: any) {
        return jsonRes(res, 400, {
          ok: false,
          error: 'invalid_bots_json',
          message: `现有 bots.json 格式损坏或不可读，已拒绝写入以保护原有配置：${err?.message ?? String(err)}`,
        });
      }
      // CLI: 把下拉传来的选择键 (普通 cliId 或 aiden-x-claude/codex) 解析成
      // { cliId, wrapperCli }——空 → 默认 claude-code; 非法键 → 400.
      let cliId: CliId;
      let wrapperCli: string | undefined;
      let cliLaunchMode: BotConfig['cliLaunchMode'];
      try {
        const key = typeof parsed.cliId === 'string' && parsed.cliId.trim() ? parsed.cliId.trim() : 'claude-code';
        const sel = resolveCliSelection(key);
        cliId = sel.cliId;
        wrapperCli = sel.wrapperCli;
        cliLaunchMode = sel.cliLaunchMode;
      } catch (err: any) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_cli', message: err?.message ?? String(err) });
      }
      const availability = checkCliAvailability({ cliId, wrapperCli, cliLaunchMode });
      if (!availability.available) {
        return jsonRes(res, 400, {
          ok: false,
          error: 'cli_not_found',
          command: availability.command,
          message: `所选 Agent 当前无法启动：${availability.reason ?? '本地启动依赖不可用'}。请先在 dashboard 所在机器安装后重试。`,
        });
      }
      // 目录模式: 'fixed' → defaultWorkingDir（直接启动）；'card' → workingDir（弹卡）。
      // 缺省不传按 'card' 处理，兼容不带该字段的旧客户端。
      const dirModeRaw = typeof parsed.dirMode === 'string' ? parsed.dirMode.trim() : '';
      if (dirModeRaw && dirModeRaw !== 'fixed' && dirModeRaw !== 'card') {
        return jsonRes(res, 400, { ok: false, error: 'invalid_dir_mode', message: 'dirMode 必须是 fixed 或 card' });
      }
      const dirMode = dirModeRaw === 'fixed' ? 'fixed' as const : dirModeRaw === 'card' ? 'card' as const : undefined;
      const rawWorkingDir = typeof parsed.workingDir === 'string' ? parsed.workingDir : undefined;
      const isCloneRequest = typeof parsed.cloneSourceAppId === 'string' && parsed.cloneSourceAppId.trim().length > 0;
      // Only a NEW fixed bot with a BLANK directory opts into the isolated
      // workspace that this one path may create. Every other case keeps the
      // historical list-aware validation: card scan roots may be a
      // comma-separated list, and clones ultimately adopt the source dir.
      let workingDir: string;
      if (!isCloneRequest && dirMode === 'fixed' && !rawWorkingDir?.trim()) {
        const directory = validateNewBotWorkingDir(undefined, 'fixed');
        if (!directory.validation.ok) {
          return jsonRes(res, 400, { ok: false, error: 'invalid_working_dir', message: `目录不存在或不是目录: ${directory.validation.path}` });
        }
        workingDir = directory.workingDir;
      } else {
        workingDir = rawWorkingDir?.trim() || '~';
        const badWorkingDirs = invalidWorkingDirs({ workingDir });
        if (badWorkingDirs.length > 0) {
          return jsonRes(res, 400, { ok: false, error: 'invalid_working_dir', message: `目录不存在或不是目录: ${badWorkingDirs.join(', ')}` });
        }
      }
      const model = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : undefined;
      const appName = typeof parsed.appName === 'string' && parsed.appName.trim() ? parsed.appName.trim() : undefined;
      if (appName && Array.from(appName).length > 64) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_app_name', message: '应用名称不能超过 64 个字符' });
      }
      const registrationModeRaw = typeof parsed.registrationMode === 'string' ? parsed.registrationMode.trim() : '';
      if (
        registrationModeRaw
        && registrationModeRaw !== 'sdk'
        && registrationModeRaw !== 'web'
        && registrationModeRaw !== 'compat'
        && registrationModeRaw !== 'local'
        && registrationModeRaw !== 'manual'
      ) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_registration_mode', message: 'registrationMode 必须是 sdk、web、compat、local 或 manual' });
      }
      // 缺省走网页会话流程（内置表单同样走网页流程）；sdk 只在调用方显式传入时使用。
      const registrationMode = registrationModeRaw === 'sdk'
        || registrationModeRaw === 'compat'
        || registrationModeRaw === 'local'
        || registrationModeRaw === 'manual'
        ? registrationModeRaw : 'web';
      const appSourceRaw = typeof parsed.appSource === 'string' ? parsed.appSource.trim() : '';
      if (appSourceRaw && appSourceRaw !== 'create' && appSourceRaw !== 'existing') {
        return jsonRes(res, 400, { ok: false, error: 'invalid_app_source' });
      }
      const appSource = appSourceRaw === 'existing' ? 'existing' as const : 'create' as const;
      if (appSource === 'existing' && registrationMode !== 'web') {
        return jsonRes(res, 400, { ok: false, error: 'existing_app_requires_web' });
      }
      const existingAppId = typeof parsed.existingAppId === 'string' ? parsed.existingAppId.trim() : '';
      if (appSource === 'existing' && !MANUAL_FEISHU_APP_ID_RE.test(existingAppId)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_existing_app_id' });
      }
      const accessModeRaw = typeof parsed.accessMode === 'string' ? parsed.accessMode.trim() : '';
      if (accessModeRaw && accessModeRaw !== 'auto' && accessModeRaw !== 'hosted' && accessModeRaw !== 'direct') {
        return jsonRes(res, 400, { ok: false, error: 'invalid_access_mode' });
      }
      const accessMode = accessModeRaw === 'hosted' || accessModeRaw === 'direct' ? accessModeRaw : 'auto';
      if (registrationMode !== 'web' && accessMode !== 'auto') {
        return jsonRes(res, 400, { ok: false, error: 'access_mode_requires_web' });
      }
      if (registrationMode === 'local' && typeof parsed.cloneSourceAppId === 'string' && parsed.cloneSourceAppId.trim()) {
        return jsonRes(res, 400, { ok: false, error: 'local_clone_unsupported', message: '本地模式不克隆飞书机器人。' });
      }
      if (registrationMode === 'local' && parsed.requireCriticalScopesBeforeActivation === true) {
        return jsonRes(res, 400, { ok: false, error: 'local_scope_gate_unsupported', message: '本地机器人没有飞书权限可校验。' });
      }
      if (registrationMode === 'manual' && typeof parsed.cloneSourceAppId === 'string' && parsed.cloneSourceAppId.trim()) {
        return jsonRes(res, 400, { ok: false, error: 'manual_clone_unsupported', message: '手动填入已有应用凭证不支持克隆其他机器人配置。' });
      }
      if (registrationMode === 'manual' && parsed.requireCriticalScopesBeforeActivation === true) {
        return jsonRes(res, 400, { ok: false, error: 'manual_scope_gate_unsupported', message: '手动模式不走开放平台自动权限激活。' });
      }
      let manualParams: { brand: 'feishu' | 'lark'; appId: string; appSecret: string; allowedUsers: string[] } | undefined;
      if (registrationMode === 'manual') {
        const brandRaw = typeof parsed.brand === 'string' ? parsed.brand.trim().toLowerCase() : '';
        if (brandRaw && brandRaw !== 'feishu' && brandRaw !== 'lark') {
          return jsonRes(res, 400, { ok: false, error: 'invalid_brand', message: 'brand 必须是 feishu 或 lark' });
        }
        const brand = brandRaw === 'lark' ? 'lark' as const : 'feishu' as const;
        const appId = typeof parsed.appId === 'string' ? parsed.appId.trim() : '';
        if (!MANUAL_FEISHU_APP_ID_RE.test(appId)) {
          return jsonRes(res, 400, { ok: false, error: 'invalid_app_id', message: 'App ID 格式无效，请填写飞书/Lark 开放平台提供的 cli_ 开头 App ID。' });
        }
        if (!isValidManualAppSecret(parsed.appSecret)) {
          return jsonRes(res, 400, { ok: false, error: 'invalid_app_secret', message: 'App Secret 不能为空且不能包含控制字符。' });
        }
        const appSecret = parsed.appSecret.trim();
        const manualOwners = Array.isArray(parsed.allowedUsers)
          ? parsed.allowedUsers.filter((v): v is string => typeof v === 'string').map(v => v.trim()).filter(Boolean)
          : typeof parsed.owner === 'string'
            ? parseOwnerEntries(parsed.owner)
            : [];
        const invalidOwners = findInvalidAllowedUserEntries(manualOwners);
        if (invalidOwners.length > 0) {
          return jsonRes(res, 400, {
            ok: false,
            error: 'invalid_entries',
            message: `不是完整邮箱、手机号（大陆 11 位 / 海外带 + 国家码）、union_id(on_) 或 open_id(ou_)：${invalidOwners.join(', ')}`,
          });
        }
        if (!hasOwnerEntry(manualOwners)) {
          return jsonRes(res, 400, {
            ok: false,
            error: 'no_owner',
            message: '至少需要填写一个完整邮箱、手机号（大陆 11 位 / 海外带 + 国家码）、union_id(on_) 或 open_id(ou_) 作为管理员。',
          });
        }
        if (readBotsJsonOrEmpty(BOTS_JSON_PATH).some((entry: any) => entry?.larkAppId === appId)) {
          return jsonRes(res, 409, {
            ok: false,
            error: 'duplicate_app',
            message: `应用 ${appId} 已存在，请勿重复添加。`,
          });
        }
        manualParams = { brand, appId, appSecret, allowedUsers: manualOwners };
      }
      const sessionModeRaw = typeof parsed.sessionMode === 'string' ? parsed.sessionMode.trim() : '';
      if (registrationMode !== 'web' && sessionModeRaw) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_session_mode', message: 'sessionMode 只用于飞书 Web 登录' });
      }
      if (registrationMode === 'web' && sessionModeRaw && sessionModeRaw !== 'reuse' && sessionModeRaw !== 'qr') {
        return jsonRes(res, 400, { ok: false, error: 'invalid_session_mode', message: 'sessionMode 必须是 reuse 或 qr' });
      }
      const identityRecord = parsed.expectedIdentity && typeof parsed.expectedIdentity === 'object' && !Array.isArray(parsed.expectedIdentity)
        ? parsed.expectedIdentity as Record<string, unknown>
        : {};
      const expectedIdentity = typeof identityRecord.userId === 'string' && identityRecord.userId
        && typeof identityRecord.tenantId === 'string' && identityRecord.tenantId
        ? { userId: identityRecord.userId, tenantId: identityRecord.tenantId }
        : undefined;
      if (registrationMode === 'web' && sessionModeRaw === 'reuse' && !expectedIdentity) {
        return jsonRes(res, 400, { ok: false, error: 'missing_expected_identity', message: '免扫码添加前必须确认当前账号与企业' });
      }
      const sessionMode = sessionModeRaw === 'reuse' ? 'reuse' as const : 'qr' as const;
      if (
        parsed.requireCriticalScopesBeforeActivation !== undefined
        && typeof parsed.requireCriticalScopesBeforeActivation !== 'boolean'
      ) {
        return jsonRes(res, 400, {
          ok: false,
          error: 'invalid_critical_scope_activation_gate',
          message: 'requireCriticalScopesBeforeActivation 必须是 boolean',
        });
      }
      const job = botOnboarding.start({
        appName,
        ...(typeof parsed.cloneSourceAppId === 'string' && parsed.cloneSourceAppId.trim()
          ? { cloneSourceAppId: parsed.cloneSourceAppId.trim() }
          : {}),
        registrationMode,
        ...(registrationMode === 'web' ? {
          sessionMode, expectedIdentity, appSource, accessMode,
          ...(appSource === 'existing' ? { existingAppId } : {}),
        } : {}),
        ...(manualParams ? manualParams : {}),
        cliId,
        wrapperCli,
        cliLaunchMode,
        workingDir,
        dirMode,
        model,
        ...(registrationMode === 'local' || registrationMode === 'manual'
          ? {}
          : {
              ...(typeof parsed.autoAvoidApproval === 'boolean' ? { autoAvoidApproval: parsed.autoAvoidApproval } : {}),
              ...(parsed.requireCriticalScopesBeforeActivation === true
                ? { requireCriticalScopesBeforeActivation: true }
                : {}),
            }),
      });
      return jsonRes(res, 202, { job: botOnboarding.get(job.id) });
    }
    const hostedRetry = url.pathname.match(/^\/api\/bot-onboarding\/([^/]+)\/hosted-enrollment\/retry$/);
    if (req.method === 'POST' && hostedRetry) {
      if (!legacyAuthed || requestIdentity?.kind !== 'legacy-dashboard') {
        return jsonRes(res, 403, { ok: false, error: 'hosted_enrollment_admin_required' });
      }
      if (!enforceControlCsrf(req, res, requestIdentity)) return;
      const result = await botOnboarding.retryHostedEnrollment(decodeURIComponent(hostedRetry[1]!));
      return jsonRes(res, result.error === 'unknown_onboarding_job' ? 404 : 200, {
        ...result,
        job: botOnboarding.get(decodeURIComponent(hostedRetry[1]!)),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/bot-onboarding/recover-permissions') {
      let parsed: {
        workingDir?: unknown;
        predecessorJobId?: unknown;
        expectedAppId?: unknown;
        priorRecoveryJobId?: unknown;
        requireCriticalScopesBeforeActivation?: unknown;
      };
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const workingDir = typeof parsed.workingDir === 'string' ? parsed.workingDir.trim() : '';
      const predecessorJobId = typeof parsed.predecessorJobId === 'string' ? parsed.predecessorJobId.trim() : '';
      const expectedAppId = typeof parsed.expectedAppId === 'string' ? parsed.expectedAppId.trim() : '';
      const priorRecoveryJobId = typeof parsed.priorRecoveryJobId === 'string' ? parsed.priorRecoveryJobId.trim() : undefined;
      if (
        parsed.requireCriticalScopesBeforeActivation !== undefined
        && typeof parsed.requireCriticalScopesBeforeActivation !== 'boolean'
      ) {
        return jsonRes(res, 400, {
          ok: false,
          error: 'invalid_critical_scope_activation_gate',
          message: 'requireCriticalScopesBeforeActivation 必须是 boolean',
        });
      }
      if (!workingDir || !predecessorJobId || !expectedAppId || invalidWorkingDirs({ workingDir }).length > 0) {
        return jsonRes(res, 400, { ok: false, error: 'permission_recovery_target_invalid' });
      }
      const recovered = botOnboarding.startPermissionRecovery({
        workingDir,
        predecessorJobId,
        expectedAppId,
        priorRecoveryJobId,
        ...(parsed.requireCriticalScopesBeforeActivation === true
          ? { requireCriticalScopesBeforeActivation: true }
          : {}),
      });
      if (!recovered.ok) {
        const status = recovered.error === 'permission_recovery_target_missing' ? 404
          : recovered.error === 'permission_recovery_target_ambiguous' ? 409
            : recovered.error === 'permission_recovery_state_unavailable' ? 503
            : 400;
        return jsonRes(res, status, recovered);
      }
      return jsonRes(res, 202, { job: botOnboarding.get(recovered.job.id) });
    }
    let mScopePropagation: RegExpMatchArray | null;
    if (
      req.method === 'POST'
      && (mScopePropagation = url.pathname.match(
        /^\/api\/bot-onboarding\/([^/]+)\/complete-scope-propagation$/,
      ))
    ) {
      const onboardingId = decodeURIComponent(mScopePropagation[1]);
      let parsed: { workingDir?: unknown; expectedAppId?: unknown };
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const workingDir = typeof parsed.workingDir === 'string' ? parsed.workingDir.trim() : '';
      const expectedAppId = typeof parsed.expectedAppId === 'string' ? parsed.expectedAppId.trim() : '';
      if (!workingDir || !expectedAppId || invalidWorkingDirs({ workingDir }).length > 0) {
        return jsonRes(res, 400, { ok: false, error: 'permission_recovery_target_invalid' });
      }
      const completed = await botOnboarding.completeScopePropagation({
        jobId: onboardingId,
        workingDir,
        expectedAppId,
      });
      if (!completed.ok) {
        const status = completed.error === 'permission_recovery_target_missing' ? 404
          : completed.error === 'permission_recovery_target_ambiguous' ? 409
            : completed.error === 'permission_recovery_scopes_pending' ? 425
              : (
                  completed.error === 'permission_recovery_state_unavailable'
                  || completed.error === 'permission_recovery_activation_failed'
                ) ? 503
                : 400;
        return jsonRes(res, status, completed);
      }
      return jsonRes(res, 200, { job: botOnboarding.get(onboardingId) });
    }
    let mOwner: RegExpMatchArray | null;
    if (req.method === 'POST' && (mOwner = url.pathname.match(/^\/api\/bot-onboarding\/([^/]+)\/owner$/))) {
      // needs_owner 状态下用户手动提交 owner：扫码人身份验证不了时的兜底入口。
      // submitOwner 内部做格式 + 可用性校验, 通过才落盘并转 completed。
      const onboardingId = decodeURIComponent(mOwner[1]);
      let parsedOwner: { owner?: unknown; allowedUsers?: unknown };
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        parsedOwner = raw ? JSON.parse(raw) : {};
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      // 接受 owner 字符串 (逗号/空白分隔，保留带空格的国际手机号) 或 allowedUsers 数组。
      const entries = Array.isArray(parsedOwner.allowedUsers)
        ? parsedOwner.allowedUsers.filter((v): v is string => typeof v === 'string')
        : typeof parsedOwner.owner === 'string'
          ? parseOwnerEntries(parsedOwner.owner)
          : [];
      const r = await botOnboarding.submitOwner(onboardingId, entries);
      if (!r.ok) {
        const status = r.error === 'unknown_onboarding_job'
          ? 404
          : r.error === 'onboarding_cancelled'
            ? 409
            : 400;
        return jsonRes(res, status, r);
      }
      return jsonRes(res, 200, { job: botOnboarding.get(onboardingId) });
    }
    let mCancel: RegExpMatchArray | null;
    if (req.method === 'POST' && (mCancel = url.pathname.match(/^\/api\/bot-onboarding\/([^/]+)\/cancel$/))) {
      let onboardingId: string;
      try {
        onboardingId = decodeURIComponent(mCancel[1]);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_request' });
      }
      const r = botOnboarding.cancel(onboardingId);
      if (!r.ok) {
        const status = r.error === 'unknown_onboarding_job' ? 404 : 409;
        return jsonRes(res, status, r);
      }
      return jsonRes(res, 200, { ok: true, job: r.job });
    }
    let mOnboard: RegExpMatchArray | null;
    if (req.method === 'GET' && (mOnboard = url.pathname.match(/^\/api\/bot-onboarding\/([^/]+)$/))) {
      const job = botOnboarding.get(decodeURIComponent(mOnboard[1]));
      if (!job) return jsonRes(res, 404, { ok: false, error: 'unknown_onboarding_job' });
      return jsonRes(res, 200, { job });
    }

    // 飞书 Web 登录态刷新（改名缺登录态 → dashboard 扫码）。POST 受 dashboard 的
    // 写操作 auth 闸保护（非 GET 需 owner cookie）；GET 仅暴露二维码+状态，扫码
    // 授权的是扫码人自己的账号，风险模型与 onboarding 第二个二维码一致。
    if (req.method === 'POST' && url.pathname === '/api/feishu-login/start') {
      return jsonRes(res, 202, { login: feishuLogin.start() });
    }
    if (req.method === 'GET' && url.pathname === '/api/feishu-login/status') {
      return jsonRes(res, 200, { login: feishuLogin.get() });
    }

    let m: RegExpMatchArray | null;
    const pinSessionRoute = url.pathname.match(/^\/api\/sessions\/([^/]+)\/model-pin$/);
    const pinBotRoute = url.pathname.match(/^\/api\/bots\/([^/]+)\/model-pins$/);
    if ((pinSessionRoute && req.method === 'DELETE') || (pinBotRoute && ['GET', 'DELETE'].includes(req.method ?? ''))) {
      if (!authed) return jsonRes(res, 403, { ok: false, error: 'host_management_required' });
      if (req.method !== 'GET' && !sessionWriteOriginAllowed(req, '/api/sessions/model-pins')) return jsonRes(res, 403, { ok: false, error: 'invalid_origin' });
      const owner = pinBotRoute ? decodeURIComponent(pinBotRoute[1]) : aggregator.ownerOf(decodeURIComponent(pinSessionRoute![1]));
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, url.pathname, { method: req.method, signal: AbortSignal.timeout(15_000) });
      res.writeHead(upstream.status, { 'content-type': 'application/json' }); res.end(await upstream.text()); return;
    }
    const qoderModeRoute = url.pathname.match(/^\/api\/sessions\/([^/]+)\/mode$/);
    if (req.method === 'POST' && qoderModeRoute) {
      if (!authed) return jsonRes(res, 403, { ok: false, error: 'host_management_required' });
      if (!sessionWriteOriginAllowed(req, url.pathname)) return jsonRes(res, 403, { ok: false, error: 'invalid_origin' });
      let sid: string;
      try { sid = decodeURIComponent(qoderModeRoute[1]!); }
      catch { return jsonRes(res, 400, { ok: false, error: 'invalid_identity' }); }
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      let rawBody: unknown;
      try { rawBody = await readJsonBody(req, 4096); }
      catch (err) {
        return jsonRes(res, err instanceof DashboardJsonBodyTooLargeError ? 413 : 400, {
          ok: false,
          error: err instanceof DashboardJsonBodyTooLargeError ? 'body_too_large' : 'bad_json',
        });
      }
      let upstream: Response;
      try {
        upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sid)}/mode`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(rawBody ?? {}),
          signal: AbortSignal.timeout(40_000),
        });
      } catch (err: any) {
        const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        return jsonRes(res, timedOut ? 504 : 502, {
          ok: false,
          error: timedOut ? 'daemon_timeout' : (err?.message ?? String(err)),
        });
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(await upstream.text());
      return;
    }
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(close|locate|resume|restart|start)$/))) {
      const sid = decodeURIComponent(m[1]); const op = m[2] as DashboardSessionAction;
      // P1-11：locate 与接管/解锁同属工作台三项操作能力，同样是无 body POST。
      if (op === 'locate' && requestIdentity && !enforceControlCsrf(req, res, requestIdentity)) return;
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const row = aggregator.getSession(sid);
      const rootId = typeof row?.rootMessageId === 'string' && row.rootMessageId
        ? row.rootMessageId
        : typeof row?.chatId === 'string' && row.chatId
          ? row.chatId
          : undefined;
      // Defensive client-side deadline: the daemon side of every op here replies
      // promptly (close resolves its fence on the worker's flushed ACK; restart/
      // resume/start return after a fire-and-forget IPC). Close gets a separate
      // 60s budget because Riff's 23s remote-cancel prepare and 29s worker-kill
      // backstop are serialized; all other actions stay bounded at 15s.
      let upstream: Response;
      try {
        upstream = await proxyToDaemon(owner, `/api/sessions/${sid}/${op}`, {
          method: 'POST',
          ...(op === 'close'
            ? {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ rootId, closeSource: 'dashboard' }),
              }
            : {}),
          signal: AbortSignal.timeout(dashboardSessionActionTimeoutMs(op)),
        });
      } catch (err: any) {
        const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        return jsonRes(res, timedOut ? 504 : 502, {
          ok: false,
          error: timedOut ? 'daemon_timeout' : (err?.message ?? String(err)),
        });
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // 部署 owner 资料（左上角头像）。authed-only；代理到任一在线 daemon。
    if (req.method === 'GET' && url.pathname === '/api/owner-profile') {
      const d = [...registry.list()].sort((a, b) => a.botIndex - b.botIndex)[0];
      if (!d) return jsonRes(res, 503, { ok: false, error: 'no_daemon' });
      const upstream = await proxyToDaemon(d.larkAppId, '/api/owner-profile', { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // ── 团队看板（本地托管团队，host=本部署）：共享编排 + 成员上报快照 ──────
    // authed-only（不在公开读白名单）。远程团队走 /api/team/remote-board 代理。
    let mBoard: RegExpMatchArray | null;
    if (req.method === 'GET' && (mBoard = url.pathname.match(/^\/api\/team\/board\/local\/([^/]+)$/))) {
      const teamId = decodeURIComponent(mBoard[1]);
      return jsonRes(res, 200, {
        ok: true,
        board: readTeamBoard(config.session.dataDir, teamId),
        reports: listTeamReports(config.session.dataDir, teamId),
      });
    }
    if (req.method === 'POST' && (mBoard = url.pathname.match(/^\/api\/team\/board\/local\/([^/]+)\/move$/))) {
      const teamId = decodeURIComponent(mBoard[1]);
      const moveBody = await readJsonBody(req) as any;
      const entry = setTeamBoardEntry(config.session.dataDir, teamId, String(moveBody?.sessionId ?? ''), moveBody?.column, moveBody?.position);
      if (!entry) return jsonRes(res, 400, { ok: false, error: 'bad_request' });
      return jsonRes(res, 200, { ok: true, entry });
    }

    // 看板放置 / 重命名 / 锁定：带 JSON body 的会话写操作，原样转发给 owner daemon。
    // 不在公开读白名单内 → 只读访客在 decideDashboardAuth 已被 401。
    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(board|rename|lock|live-stage)$/))) {
      const sid = decodeURIComponent(m[1]); const op = m[2];
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const upstream = await proxyToDaemon(owner, `/api/sessions/${sid}/${op}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/private-guidance$/))) {
      const operatorUnionId = requestIdentity?.kind === 'feishu-h5' ? requestIdentity.principalUnionId : undefined;
      if (!requestIdentity || (!authed && !coManager && !operatorUnionId)) return jsonRes(res, 403, { error: '值班管理身份才能访问' });
      if (!enforceControlCsrf(req, res, requestIdentity)) return;
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { error: 'unknown_session' });
      const { op, text, images, attachments, revision, turnId, target, allowPublish } = (await readJsonBody(req, allowOwnerActor || coManager ? DASHBOARD_IMAGE_JSON_LIMIT : 48_000) ?? {}) as Record<string, unknown>;
      const privateAppend = coManager && op === 'append' && allowPublish !== true;
      if (!allowOwnerActor && !privateAppend && (op === 'append' || op === 'guide' || op === 'publish-answer')) {
        return jsonRes(res, 403, { error: '需要后台管理员身份' });
      }
      // Proxy-publish stays owner-only for EVERY platform owner-role identity,
      // including an actorless dashboard:manage machine grant: such an identity
      // is not the legacy machine owner and must not reach the daemon publish
      // path. The positive append/read narrow surface is separately gated by
      // the attributable `coManager` predicate.
      if (platformOwner && op === 'publish') return jsonRes(res, 403, { error: '需要后台管理员身份' });
      // Low-privilege attributable co-managers may only open or append-as-self.
      if (coManager && !authed && op !== 'open' && !privateAppend) return jsonRes(res, 403, { error: '需要后台管理员身份' });
      const guidanceRoute = privateAppend ? 'private-guidance-v2' : 'private-guidance';
      const upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sid)}/${guidanceRoute}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, text, images, attachments, revision, turnId, target, allowPublish,
          ...(authed ? {} : { operatorUnionId }),
          ...(coManager ? { coManager: { unionId: requestIdentity.principalUnionId } } : {}),
        }),
      });
      res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(await upstream.text());
      return;
    }

    // 会话历史（飞书消息实时拉取）。不在公开读白名单 → 只读访客 401。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/history$/))) {
      const sid = decodeURIComponent(m[1]);
      if (!localSessionHistoryAllowed(aggregator.getSession(sid)?.chatId as string | undefined, legacyAuthed)) {
        return jsonRes(res, 403, { ok: false, error: 'local_history_requires_host_auth' });
      }
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sid)}/history${url.search ?? ''}`, { method: 'GET' });
      const historyBody = await upstream.text();
      // A stale/missing aggregate row must not let the Feishu-history capability
      // widen into native local transcripts after the owning daemon resolves it.
      if (!localHistoryResponsePermitted(historyBody, legacyAuthed)) {
        return jsonRes(res, 403, { ok: false, error: 'local_history_requires_host_auth' });
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(historyBody);
      return;
    }

    // Card 2.0 水合与 @ 提及候选：和 /history 相同的 owner-only / 本地历史边界。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(history\/cards|members)$/))) {
      const sid = decodeURIComponent(m[1]);
      const route = m[2];
      if (!localSessionHistoryAllowed(aggregator.getSession(sid)?.chatId as string | undefined, legacyAuthed)) {
        return jsonRes(res, 403, { ok: false, error: 'local_history_requires_host_auth' });
      }
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(
        owner,
        `/api/sessions/${encodeURIComponent(sid)}/${route}${url.search ?? ''}`,
        { method: 'GET' },
      );
      const routeBody = await upstream.text();
      // The aggregator row can be stale while the owning daemon resolves a
      // private schedule session. Apply the same post-response boundary as
      // /history so the pre-check cannot be bypassed by a missing/stale chatId.
      if (!localHistoryResponsePermitted(routeBody, legacyAuthed)) {
        return jsonRes(res, 403, { ok: false, error: 'local_history_requires_host_auth' });
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(routeBody);
      return;
    }

    // 会话历史按需表情回应批量拉取（owner-only）。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/history\/reactions$/))) {
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sid)}/history/reactions${url.search ?? ''}`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // 会话历史合并转发展开（owner-only）。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/history\/([^/]+)\/merge-forward$/))) {
      const sid = decodeURIComponent(m[1]);
      const mid = decodeURIComponent(m[2]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sid)}/history/${encodeURIComponent(mid)}/merge-forward`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // 会话历史媒体资源代理（图片/文件/音视频；owner-only，透传安全响应头并保留二进制流）。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/media\/([^/]+)\/([^/]+)$/))) {
      const sid = decodeURIComponent(m[1]);
      const mid = decodeURIComponent(m[2]);
      const rkey = decodeURIComponent(m[3]);
      if (mid.startsWith('duty-image-') && !allowOwnerActor && !coManager) return jsonRes(res, 403, { error: '需要后台管理员身份' });
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(
        owner,
        `/api/sessions/${encodeURIComponent(sid)}/media/${encodeURIComponent(mid)}/${encodeURIComponent(rkey)}${url.search}`,
        { method: 'GET' },
      );
      const body = Buffer.from(await upstream.arrayBuffer());
      const headers: Record<string, string> = {
        'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
        'content-length': String(body.length),
        'x-content-type-options': upstream.headers.get('x-content-type-options') || 'nosniff',
      };
      const disp = upstream.headers.get('content-disposition');
      if (disp) headers['content-disposition'] = disp;
      const csp = upstream.headers.get('content-security-policy');
      if (csp) headers['content-security-policy'] = csp;
      const cache = upstream.headers.get('cache-control');
      if (cache) headers['cache-control'] = cache;
      // The owner daemon already checked the session/resource binding and size
      // before returning these bytes. Only playable inline media supports seeking.
      if (upstream.status === 200 && disp === 'inline' && /^(?:audio|video)\//.test(headers['content-type']!)) {
        headers['accept-ranges'] = 'bytes';
        // The daemon doesn't provide an ETag/Last-Modified validator.
        const range = parseByteRange(req.headers['if-range'] ? undefined : req.headers.range, body.length);
        if (range.kind === 'unsatisfiable') {
          headers['content-range'] = `bytes */${body.length}`;
          headers['content-length'] = '0';
          res.writeHead(416, headers);
          res.end();
          return;
        }
        if (range.kind === 'range') {
          const chunk = body.subarray(range.start, range.end + 1);
          headers['content-range'] = `bytes ${range.start}-${range.end}/${body.length}`;
          headers['content-length'] = String(chunk.length);
          res.writeHead(206, headers);
          res.end(chunk);
          return;
        }
      }
      res.writeHead(upstream.status, headers);
      res.end(body);
      return;
    }

    if (await handleNativeOwnerSendDashboardRoutes(req, res, url, {
      identity: requestIdentity,
      csrfTokens: controlCsrfTokens,
      loadBot: appId => loadBotConfigs().find(bot => bot.larkAppId === appId),
      readGlobalConfig: () => readGlobalConfig(),
      hasOnlineDaemon: appId => Boolean(registry.getByAppId(appId)),
      ownerOfSession: sid => aggregator.ownerOf(sid),
      proxyToDaemon,
      readJsonBody,
      isBodyTooLarge: err => err instanceof DashboardJsonBodyTooLargeError,
      probeCoordinator: offlineNativeOwnerSendProbeCoordinator,
    })) {
      return;
    }

    if (await handleDashboardImUserBridgeHttp(req, res, url, {
      identity: requestIdentity,
      csrfTokens: controlCsrfTokens,
      ownerOf: sid => aggregator.ownerOf(sid),
      proxyToDaemon,
      statusDeps: { forbiddenPorts: pluginProxyForbiddenPorts },
    })) {
      return;
    }
    // 单会话元信息（状态/标题/cli/工作目录等）。dashboard 之前只代理了
    // GET /api/sessions（列表），没有单会话 :id 路由，编程式调用方（如任务
    // 编排器的「任务详情」面板）走 getMeta 会落到最底的 404 not_found_yet。
    // owner-only；ownerOf 对已关闭会话仍可解析。放在 trigger-result 之后，
    // 避免把 /trigger-result、/insight 等子路径吞进这个单段匹配。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)$/))) {
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${sid}`, { method: 'GET' });
      const raw = await upstream.text();
      if (!upstream.ok) {
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(raw);
        return;
      }
      let body: unknown;
      try { body = JSON.parse(raw); }
      catch { return jsonRes(res, 502, { ok: false, error: 'invalid_daemon_response' }); }
      return jsonRes(res, upstream.status, projectSessionDetailForBrowser(body));
    }

    // Owner authentication above applies; never fall back to a broad interrupt.
    const sessionStop = await proxySessionStopControl(req.method, url.pathname, {
      ownerOf: sid => aggregator.ownerOf(sid), proxyToDaemon,
    });
    if (sessionStop) {
      res.writeHead(sessionStop.status, { 'content-type': 'application/json' });
      res.end(await sessionStop.text());
      return;
    }

    // 异步 trigger 结果轮询（asyncReturnSessionId 模式的权威查询端点）。
    // 四态 running/completed/failed/not_found，daemon 重启后从持久化结果兜底
    // 重建 completed。owner-only（写权限 cookie），代理到 owner daemon 同名 IPC。
    // ownerOf 对已关闭会话仍可解析（aggregator 的 /api/sessions 含 closed）。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/trigger-result$/))) {
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) {
        if (triggerPeerRouter) {
          const abortController = new AbortController();
          const onAborted = () => abortController.abort(new Error('client_aborted'));
          const onResClose = () => { if (!res.writableEnded) abortController.abort(new Error('client_closed')); };
          req.on('aborted', onAborted);
          res.on('close', onResClose);
          try {
            const triggerId = url.searchParams.get('triggerId') ?? undefined;
            const remote = await triggerPeerRouter.queryTriggerResult({
              sessionId: sid,
              ...(triggerId ? { triggerId } : {}),
              signal: abortController.signal,
            });
            if (res.writableEnded || res.headersSent || res.destroyed) return;
            if (remote) {
              res.writeHead(remote.status, {
                'content-type': 'application/json',
                'x-botmux-peer-forwarded': '1',
                ...(remote.executedReplicaId ? { 'x-botmux-executed-replica': remote.executedReplicaId } : {}),
              });
              res.end(remote.bodyText);
              return;
            }
          } finally {
            req.off('aborted', onAborted);
            res.off('close', onResClose);
          }
        }
        return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      }
      const upstream = await proxyToDaemon(owner, `/api/sessions/${sid}/trigger-result${url.search ?? ''}`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/trigger-result\/supersede$/))) {
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const upstream = await proxyToDaemon(owner, `/api/sessions/${sid}/trigger-result/supersede`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // 会话 insight（只读 trace 分析：动作 span / 失败聚合 / 规则建议）。
    // owner-only：不在公开读白名单 → decideDashboardAuth 已对只读访客 401，
    // 公开/联邦访客看不到 tab 也拿不到 span。代理到 owner daemon 的同名 IPC。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/turns$/))) {
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sid)}/turns${url.search}`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(await upstream.text());
      return;
    }

    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/insight$/))) {
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${sid}/insight${url.search ?? ''}`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/insight\/turn\/([^/]+)$/))) {
      const sid = decodeURIComponent(m[1]);
      const turnIndex = decodeURIComponent(m[2]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${sid}/insight/turn/${turnIndex}${url.search ?? ''}`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // Writable web-terminal link (token-bearing). Not in any public allow-list,
    // so decideDashboardAuth has already 401'd unauthenticated callers before we
    // get here — the token only reaches authenticated dashboard sessions.
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/write-link$/))) {
      // Short H5 sessions use the tokenless /control/takeover lease. Returning
      // the legacy stable capability here would bypass release/expiry/disconnect
      // enforcement and leak a token into browser-visible JSON.
      if (!legacyAuthed) return dashboardControlJson(res, 403, { ok: false, error: 'control_takeover_required' });
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const target = url.searchParams.get('target') === 'preferred' ? '?target=preferred' : '';
      const upstream = await proxyToDaemon(owner, `/api/sessions/${encodeURIComponent(sid)}/write-link${target}`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // Read-only web-terminal link. The Workbench terminal pane uses it so the
    // frame authenticates by capability instead of by Dashboard cookie, which
    // a Feishu WebView's WebSocket does not carry.
    //
    // Two things about the daemon's answer never reach the browser (P1-5):
    //   • its `?viewToken=` is the worker's per-boot card token, unbound to the
    //     requesting authentication. It is consumed here — converted to a
    //     one-way worker generation id — and REPLACED with a short-lived signed
    //     read grant bound to sessionId + authSessionId + expiresAt + that
    //     generation + `audience: central`;
    //   • its ORIGIN is the daemon terminal proxy / worker port, both network
    //     reachable and both blind to logout. We answer with a same-origin
    //     relative path instead, so the only entry point the browser ever learns
    //     is this dashboard's front proxy — the one place that checks auth
    //     session liveness and countersigns the hop for the worker.
    // A view capability can never send input, so this stays safe for any
    // identity allowed to observe the session; unauthenticated callers were
    // already rejected by the auth decision above (no public allow-list).
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/view-link$/))) {
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${sid}/view-link`, { method: 'GET' });
      if (upstream.status !== 200) {
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
      let upstreamUrl: unknown;
      try {
        upstreamUrl = (JSON.parse(await upstream.text()) as { url?: unknown }).url;
      } catch {
        upstreamUrl = undefined;
      }
      // No generation ⇒ no pinned capability. Fail closed rather than mint one
      // that would outlive the worker boot it was meant for.
      const generation = upstreamWorkerViewGeneration(SECRET, upstreamUrl);
      const minted = requestIdentity && generation
        ? mintTerminalViewCapability(SECRET, sid, requestIdentity, generation)
        : null;
      const rewritten = minted ? centralViewLinkPath(sid, minted.token) : null;
      // Fail closed rather than fall back to the unbound upstream token/origin.
      if (!minted || !rewritten) return jsonRes(res, 502, { ok: false, error: 'view_link_unavailable' });
      return jsonRes(res, 200, { ok: true, url: rewritten, expiresAt: minted.expiresAt });
    }

    // Browser-safe preview metadata. The literal loopback host/port remains in
    // the aggregator only; this authenticated API returns a same-origin path.
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/preview$/))) {
      const sid = decodeURIComponent(m[1]);
      const resolution = resolveDashboardSessionPreview(sid);
      if (!resolution.ok) return jsonRes(res, resolution.status, { ok: false, error: resolution.error });
      const preview = previewDescriptorFromRow(aggregator.getSession(sid));
      if (!preview) return jsonRes(res, 404, { ok: false, error: 'preview_not_registered' });
      return jsonRes(res, 200, { ok: true, preview });
    }


    // Dashboard「复现命令」：透传到 owning daemon 取该 session 的真实 CLI 调用。
    // 与 write-link 同样只在管理 cookie（写权限）下可达：命令含 token/凭证。
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/sessions\/([^/]+)\/spawn-command$/))) {
      if (!legacyAuthed) return dashboardControlJson(res, 403, { ok: false, error: 'legacy_owner_required' });
      const sid = decodeURIComponent(m[1]);
      const owner = aggregator.ownerOf(sid);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_session' });
      const upstream = await proxyToDaemon(owner, `/api/sessions/${sid}/spawn-command`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/schedules/calendars') {
      const larkAppId = url.searchParams.get('larkAppId')?.trim();
      if (!larkAppId) return jsonRes(res, 400, { ok: false, error: 'larkAppId_required' });
      const upstream = await proxyToDaemon(larkAppId, '/api/schedules/calendars', { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/schedules\/([^/]+)\/logs$/))) {
      const id = decodeURIComponent(m[1]);
      const owner = resolveScheduleOwner(id);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_schedule' });
      const upstream = await proxyToDaemon(
        owner,
        `/api/schedules/${encodeURIComponent(id)}/logs${url.search}`,
        { method: 'GET' },
      );
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    if (req.method === 'POST' && (m = url.pathname.match(/^\/api\/schedules\/([^/]+)\/(run|pause|resume|delivery)$/))) {
      const id = decodeURIComponent(m[1]); const op = m[2];
      const owner = resolveScheduleOwner(id);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_schedule' });
      let init: RequestInit = { method: 'POST' };
      if (op === 'delivery') {
        let body: unknown;
        try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
        init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        };
      }
      const upstream = await proxyToDaemon(owner, `/api/schedules/${id}/${op}`, init);
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // Test the current unsaved Bash precondition draft on the selected bot's
    // daemon. Executes arbitrary host Bash, so it is strictly local-owner-only
    // (`legacyAuthed`) and intentionally has no schedule id.
    if (req.method === 'POST' && url.pathname === '/api/schedules/precondition/test') {
      if (!legacyAuthed) return jsonRes(res, 403, { ok: false, error: 'legacy_owner_required' });
      let body: unknown;
      try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return jsonRes(res, 400, { ok: false, error: 'body_must_be_object' });
      }
      const larkAppId = typeof (body as Record<string, unknown>).larkAppId === 'string'
        ? (body as Record<string, unknown>).larkAppId as string
        : '';
      if (!larkAppId) return jsonRes(res, 400, { ok: false, error: 'larkAppId_required' });
      const upstream = await proxyToDaemon(larkAppId, '/api/schedules/precondition/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // Create a new scheduled task. Body must include `larkAppId` to select
    // which bot/daemon owns the task (multi-bot dashboards cannot guess).
    if (req.method === 'POST' && url.pathname === '/api/schedules') {
      let body: unknown;
      try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      if (body === null || typeof body !== 'object') {
        return jsonRes(res, 400, { ok: false, error: 'body_must_be_object' });
      }
      const b = body as Record<string, unknown>;
      if (!legacyAuthed && hasSchedulePreconditionMutation(b, 'create')) {
        return jsonRes(res, 403, { ok: false, error: 'legacy_owner_required' });
      }
      const larkAppId = typeof b.larkAppId === 'string' ? b.larkAppId : '';
      if (!larkAppId) return jsonRes(res, 400, { ok: false, error: 'larkAppId_required' });
      const upstream = await proxyToDaemon(larkAppId, '/api/schedules', {
        method: 'POST',
        headers: dashboardScheduleWriteHeaders(req, !!readPlatformBinding()),
        body: JSON.stringify(body),
      });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // Update an existing task (PATCH) or delete it (DELETE). Both route to
    // the daemon that owns the task. Legacy rows (no larkAppId) fall back to
    // the primary daemon (botIndex === 0) so they remain editable.
    if (req.method === 'PATCH' && (m = url.pathname.match(/^\/api\/schedules\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1]);
      const owner = resolveScheduleOwner(id);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_schedule' });
      let body: unknown;
      try { body = await readJsonBody(req); } catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      if (body === null || typeof body !== 'object') {
        return jsonRes(res, 400, { ok: false, error: 'body_must_be_object' });
      }
      if (!legacyAuthed && hasSchedulePreconditionMutation(body as Record<string, unknown>, 'update')) {
        return jsonRes(res, 403, { ok: false, error: 'legacy_owner_required' });
      }
      const upstream = await proxyToDaemon(owner, `/api/schedules/${id}`, {
        method: 'PATCH',
        headers: dashboardScheduleWriteHeaders(req, !!readPlatformBinding()),
        body: JSON.stringify(body),
      });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    if (req.method === 'DELETE' && (m = url.pathname.match(/^\/api\/schedules\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1]);
      const owner = resolveScheduleOwner(id);
      if (!owner) return jsonRes(res, 404, { ok: false, error: 'unknown_schedule' });
      const upstream = await proxyToDaemon(owner, `/api/schedules/${id}`, { method: 'DELETE' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // Workflow initiator (design 2026-11-03 workflow-dashboard-orchestration
    // §7.1): classify the login here, resolve the person and gate on the
    // orchestrating bot's own daemon.
    if (await handleWorkflowInitiatorApi(req, res, url, {
      identity: requestIdentity,
      canManageHost: authed,
      platformBound: !!readPlatformBinding(),
      featureEnabled: () => isWorkflowFeatureEnabled() && workflowNodeExecutorMode() === 'bot',
      proxyToDaemon,
    })) {
      return;
    }

    // Workflow drafts (design 2026-11-03 workflow-dashboard-orchestration D2):
    // the list reads disk; everything else goes to the draft's orchestrating
    // bot's daemon, which checks the initiator on every write.
    if (await handleWorkflowDraftsApi(req, res, url, {
      identity: requestIdentity,
      canManageHost: authed,
      platformBound: !!readPlatformBinding(),
      featureEnabled: () => isWorkflowFeatureEnabled() && workflowNodeExecutorMode() === 'bot',
      runsDir: v3RunsDir(),
      libraryDataDir: dirname(v3RunsDir()),
      proxyToDaemon,
    })) {
      return;
    }
    // 「项目」 of 新建 / 运行模板 / 复制: read on the chosen bot's daemon.
    if (await handleWorkflowProjectsApi(req, res, url, {
      canManageHost: authed,
      featureEnabled: () => isWorkflowFeatureEnabled() && workflowNodeExecutorMode() === 'bot',
      runsDir: v3RunsDir(),
      proxyToDaemon,
    })) {
      return;
    }

    // Workflow templates (design 2026-11-03 workflow-dashboard-orchestration
    // D5): the list and detail read disk; saves and runs go to the daemon of
    // the run's main bot / the template's bot, which checks the person.
    if (await handleWorkflowLibraryApi(req, res, url, {
      identity: requestIdentity,
      canManageHost: authed,
      platformBound: !!readPlatformBinding(),
      featureEnabled: () => isWorkflowFeatureEnabled() && workflowNodeExecutorMode() === 'bot',
      libraryDataDir: dirname(v3RunsDir()),
      runsDir: v3RunsDir(),
      proxyToDaemon,
    })) {
      return;
    }

    // The orchestrator picker of 「新建工作流」 (design 2026-11-03 §4.1, D3):
    // bots.json + the daemon registry, read only.
    if (handleWorkflowOrchestratorBotsApi(req, res, url, {
      canManageHost: authed,
      featureEnabled: () => isWorkflowFeatureEnabled() && workflowNodeExecutorMode() === 'bot',
      listBots: () => {
        const configs = loadBotConfigs();
        const nameOf = dashboardBotNameLookup(configs);
        return workflowOrchestratorBotOptions(
          configs,
          (larkAppId) => !!registry.getByAppId(larkAppId),
          (larkAppId) => nameOf(larkAppId) || larkAppId,
          // 「最近一次调用模型失败」: from the draft records on disk only.
          recentModelFailures(v3RunsDir()),
        );
      },
    })) {
      return;
    }

    // v3 workflow runs. Reads project directly from disk; cancel resolves the
    // immutable run owner and proxies to that daemon (the dashboard never
    // writes the v3 journal itself).
    if (await handleV3RunsApi(req, res, url, {
      runsDir: v3RunsDir(),
      proxyToDaemon,
      botName: v3RunBotNameResolver(),
    }, authed)) {
      return;
    }

    // ─── Groups (Phase B) ────────────────────────────────────────────────────

    if (req.method === 'GET' && url.pathname === '/api/groups') {
      // Fan out via the shared `buildGroupsMatrix` helper so the browser
      // route and the Route B `/__daemon/groups-matrix` endpoint return the
      // same matrix shape. Public-read carve-out: oncall bindings carry
      // workingDir (repo/customer paths) so we scrub when unauthed.
      const matrix = await groupsMatrixSnapshot.get({
        force: authed && url.searchParams.get('refresh') === '1',
      });
      if (url.searchParams.get('view') === 'compact') {
        return jsonRes(res, 200, compactGroupsMatrix(matrix));
      }
      // `?view=names` — 名称/头像专用轻量视图。完整矩阵实测 12.59MB，其中
      // chats[].memberBots 独占 12341KB；而 loadNameMaps()（web/ui.ts）只用
      // bots 的名称/头像 + chats 的 chatId/name/avatar。摘掉 memberBots 后
      // 372KB 级别，同时省掉主线程 38-70ms 的 JSON.parse。
      //
      // 不复用 `?view=compact`：那个投影没有 `bots`，名称/头像会全丢（见
      // GroupsNamesSnapshot 的注释）。
      //
      // 公开只读边界：本投影的 chats 只有 chatId/name/avatar，比
      // redactGroupsForPublic 的输出更窄（它还会保留 chatMode/memberBots），
      // 且 `bots` 在下面的默认分支对未认证访客也是原样下发的——所以这里
      // 无需按 authed 分叉，不存在新增暴露面。
      if (url.searchParams.get('view') === 'names') {
        return jsonRes(res, 200, groupsNamesMatrix(matrix));
      }
      const collaborationModes = authed
        ? new Map(listGroupCollaborationModes(config.session.dataDir).map(mode => [mode.chatId, mode]))
        : new Map();
      const projectRuntimeByChat = authed
        ? new Map(listProjectGroups(config.session.dataDir).map(project => [project.chatId, summarizeProjectRuntime(project)]))
        : new Map();
      const authenticatedChats = authed
        ? matrix.chats.map(chat => {
            const mode = collaborationModes.get(chat.chatId);
            return {
              ...chat,
              collaborationMode: mode?.mode ?? 'standard',
              ...(mode?.progressCard
                ? { projectProgressCard: resolveProjectProgressCardConfig(mode.progressCard) }
                : {}),
              ...(mode?.mode === 'project'
                ? {
                    projectCoordinatorAppId: mode.coordinatorAppId,
                    projectWorkerAppIds: mode.workerAppIds ?? [],
                    projectAutoEnrollWorkers: mode.autoEnrollWorkers === true,
                    projectImportNotify: mode.importedSessionPolicy === 'notify',
                    ...(!mode.progressCard
                      ? { projectProgressCard: resolveProjectProgressCardConfig(undefined) }
                      : {}),
                  }
                : {}),
              ...(projectRuntimeByChat.get(chat.chatId)
                ? { projectRuntime: projectRuntimeByChat.get(chat.chatId) }
                : {}),
            };
          })
        : [];
      return jsonRes(res, 200, {
        chats: authed ? authenticatedChats : redactGroupsForPublic(matrix.chats),
        bots: matrix.bots,
        ...(authed && matrix.unavailableBotIds ? { unavailableBotIds: matrix.unavailableBotIds } : {}),
      });
    }

    let mCollaborationMode: RegExpMatchArray | null;
    if ((mCollaborationMode = url.pathname.match(/^\/api\/groups\/([^/]+)\/collaboration-mode$/))) {
      const chatId = decodeURIComponent(mCollaborationMode[1]);
      if (req.method === 'GET') {
        const result = await getProjectGroupMode(chatId, projectGroupModeApiDeps);
        return jsonRes(res, result.status, result.body);
      }
      if (req.method === 'PUT') {
        let body: unknown;
        try {
          body = await readJsonBody(req, 32 * 1024);
        } catch (error) {
          const tooLarge = error instanceof DashboardJsonBodyTooLargeError;
          return jsonRes(res, tooLarge ? 413 : 400, {
            ok: false,
            error: tooLarge ? 'body_too_large' : 'bad_json',
          });
        }
        const result = await putProjectGroupMode(chatId, body, projectGroupModeApiDeps);
        return jsonRes(res, result.status, result.body);
      }
      return jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    }

    // ─── Roles (proxy to daemon) ────────────────────────────────────────────
    // POST   /api/roles/batch → collapse role reads to one request per daemon
    // GET    /api/roles/:larkAppId/:chatId → read role file
    // PUT    /api/roles/:larkAppId/:chatId → write role file
    // DELETE /api/roles/:larkAppId/:chatId → delete role file

    if (req.method === 'POST' && url.pathname === '/api/roles/batch') {
      let body: unknown;
      try { body = await readJsonBody(req); }
      catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const parsed = parseRoleBatchTargets(body);
      if (!parsed.ok) return jsonRes(res, 400, { ok: false, error: parsed.error });
      const result = await aggregateRoleBatch(parsed.targets, proxyToDaemon);
      return jsonRes(res, 200, result);
    }

    let mRole: RegExpMatchArray | null;
    if ((mRole = url.pathname.match(/^\/api\/roles\/([^/]+)\/([^/]+)$/))) {
      const larkAppId = decodeURIComponent(mRole[1]);
      const chatId = decodeURIComponent(mRole[2]);
      if (req.method === 'GET') {
        const upstream = await proxyToDaemon(larkAppId, `/api/roles/${encodeURIComponent(chatId)}`, { method: 'GET' });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        const upstream = await proxyToDaemon(larkAppId, `/api/roles/${encodeURIComponent(chatId)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        const upstreamText = await upstream.text();
        let upstreamJson: any = null;
        try { upstreamJson = JSON.parse(upstreamText); } catch { /* leave null */ }
        // 写角色会翻转群矩阵里的 hasRole → 失效快照，避免 roles 页「已配置」
        // 徽标最多陈旧 30s（对齐 oncall bind/unbind、建群/加 bot 的失效）。
        if (roleWriteShouldInvalidate(upstream.ok, upstreamJson)) groupsMatrixSnapshot.invalidate();
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(upstreamText);
        return;
      }
      if (req.method === 'DELETE') {
        const upstream = await proxyToDaemon(larkAppId, `/api/roles/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
        const upstreamText = await upstream.text();
        let upstreamJson: any = null;
        try { upstreamJson = JSON.parse(upstreamText); } catch { /* leave null */ }
        // 删角色会把 hasRole 翻回 false — 失效快照让徽标立即刷新，不等 30s TTL。
        if (roleWriteShouldInvalidate(upstream.ok, upstreamJson)) groupsMatrixSnapshot.invalidate();
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(upstreamText);
        return;
      }
    }

    // ─── Message listeners (proxy to daemon) ───────────────────────────────
    const rejectDashboardPrecheckWrite = (rawBody: string): boolean => {
      try {
        const parsed = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
        const obj = parsed as Record<string, unknown>;
        const nested = obj.listener && typeof obj.listener === 'object' && !Array.isArray(obj.listener)
          ? obj.listener as Record<string, unknown>
          : undefined;
        if (Object.prototype.hasOwnProperty.call(obj, 'precheck')
            || (nested && Object.prototype.hasOwnProperty.call(nested, 'precheck'))) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'precheck_local_config_only' }));
          return true;
        }
      } catch {
        // Malformed JSON continues to daemon's 400 bad_json handler.
      }
      return false;
    };
    const mGlobalListener = url.pathname.match(/^\/api\/global-message-listener\/([^/]+)$/);
    if (mGlobalListener && (req.method === 'GET' || req.method === 'PUT')) {
      const larkAppId = decodeURIComponent(mGlobalListener[1]);
      const chunks: Buffer[] = [];
      if (req.method === 'PUT') for await (const c of req) chunks.push(c as Buffer);
      const putBody = req.method === 'PUT' ? (Buffer.concat(chunks).toString('utf8') || '{}') : '';
      if (req.method === 'PUT' && rejectDashboardPrecheckWrite(putBody)) return;
      const upstream = await proxyToDaemon(larkAppId, '/api/global-message-listener', req.method === 'PUT'
        ? { method: 'PUT', headers: messageListenerWriteHeaders(req, !!readPlatformBinding()), body: putBody }
        : { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' }); res.end(await upstream.text()); return;
    }
    const mGroupListener = url.pathname.match(/^\/api\/group-message-listeners\/([^/]+)(?:\/([^/]+))?$/);
    if (mGroupListener && (req.method === 'GET' || req.method === 'PUT')) {
      const larkAppId = decodeURIComponent(mGroupListener[1]);
      const chatId = mGroupListener[2] ? `/${encodeURIComponent(decodeURIComponent(mGroupListener[2]))}` : '';
      const chunks: Buffer[] = [];
      if (req.method === 'PUT') for await (const c of req) chunks.push(c as Buffer);
      const putBody = req.method === 'PUT' ? (Buffer.concat(chunks).toString('utf8') || '{}') : '';
      if (req.method === 'PUT' && rejectDashboardPrecheckWrite(putBody)) return;
      const upstream = await proxyToDaemon(larkAppId, `/api/group-message-listeners${chatId}`, req.method === 'PUT'
        ? { method: 'PUT', headers: messageListenerWriteHeaders(req, !!readPlatformBinding()), body: putBody }
        : { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' }); res.end(await upstream.text()); return;
    }
    // GET    /api/message-listeners/:larkAppId/:chatId
    // PUT    /api/message-listeners/:larkAppId/:chatId
    // DELETE /api/message-listeners/:larkAppId/:chatId
    // POST   /api/message-listeners/:larkAppId/:chatId/(preview|run-preview|preflight-preview)
    // GET    /api/message-listeners/:larkAppId/:chatId/run-preview/:runId
    let mMessageListener: RegExpMatchArray | null;
    if ((mMessageListener = url.pathname.match(/^\/api\/message-listeners\/([^/]+)\/([^/]+)\/run-preview\/([^/]+)$/))) {
      const larkAppId = decodeURIComponent(mMessageListener[1]);
      const chatId = decodeURIComponent(mMessageListener[2]);
      const runId = decodeURIComponent(mMessageListener[3]);
      if (req.method === 'GET') {
        const upstream = await proxyToDaemon(
          larkAppId,
          `/api/message-listeners/${encodeURIComponent(chatId)}/run-preview/${encodeURIComponent(runId)}`,
          { method: 'GET' },
        );
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }
    if ((mMessageListener = url.pathname.match(/^\/api\/message-listeners\/([^/]+)\/([^/]+)\/(preview|run-preview|preflight-preview)$/))) {
      const larkAppId = decodeURIComponent(mMessageListener[1]);
      const chatId = decodeURIComponent(mMessageListener[2]);
      const op = mMessageListener[3];
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        if (rejectDashboardPrecheckWrite(raw)) return;
        const upstream = await proxyToDaemon(larkAppId, `/api/message-listeners/${encodeURIComponent(chatId)}/${op}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }
    if ((mMessageListener = url.pathname.match(/^\/api\/message-listeners\/([^/]+)\/([^/]+)$/))) {
      const larkAppId = decodeURIComponent(mMessageListener[1]);
      const chatId = decodeURIComponent(mMessageListener[2]);
      if (req.method === 'GET') {
        const upstream = await proxyToDaemon(larkAppId, `/api/message-listeners/${encodeURIComponent(chatId)}`, { method: 'GET' });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        if (rejectDashboardPrecheckWrite(raw)) return;
        const upstream = await proxyToDaemon(larkAppId, `/api/message-listeners/${encodeURIComponent(chatId)}`, {
          method: 'PUT',
          headers: messageListenerWriteHeaders(req, !!readPlatformBinding()),
          body: raw,
        });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
      if (req.method === 'DELETE') {
        const upstream = await proxyToDaemon(larkAppId, `/api/message-listeners/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }

    // ─── 文档评论监听 doc-watches (proxy to daemon) ─────────────────────────
    // GET    /api/doc-watches/:larkAppId
    // POST   /api/doc-watches/:larkAppId
    // PUT/DELETE /api/doc-watches/:larkAppId/:fileToken
    // 不在 PUBLIC_READ_PATHS ⟹ 未认证已被 401；写操作另要 authed（canManageHost）。
    let mDocWatch: RegExpMatchArray | null;
    if ((mDocWatch = url.pathname.match(/^\/api\/doc-watches\/([^/]+)\/([^/]+)$/))) {
      const larkAppId = decodeURIComponent(mDocWatch[1]!);
      const fileToken = decodeURIComponent(mDocWatch[2]!);
      if (req.method === 'PUT' || req.method === 'DELETE') {
        if (!authed) { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return; }
        const init: RequestInit = { method: req.method };
        if (req.method === 'PUT') {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          init.headers = { 'content-type': 'application/json' };
          init.body = Buffer.concat(chunks).toString('utf8') || '{}';
        }
        const upstream = await proxyToDaemon(larkAppId, `/api/doc-watches/${encodeURIComponent(fileToken)}`, init);
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }
    if ((mDocWatch = url.pathname.match(/^\/api\/doc-watches\/([^/]+)$/))) {
      const larkAppId = decodeURIComponent(mDocWatch[1]!);
      if (req.method === 'GET') {
        const upstream = await proxyToDaemon(larkAppId, '/api/doc-watches', { method: 'GET' });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
      if (req.method === 'POST') {
        if (!authed) { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'forbidden' })); return; }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        const upstream = await proxyToDaemon(larkAppId, '/api/doc-watches', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }

    // ─── 免@ 斜杠命令 commandTriggers (proxy to daemon) ─────────────────────
    // GET /api/command-triggers/:larkAppId
    // PUT /api/command-triggers/:larkAppId
    // PUT /api/command-triggers/:larkAppId/chats/:chatId
    // GET /api/command-triggers/:larkAppId/conflicts?cmds=/solve,/clear
    let mCommandTrigger: RegExpMatchArray | null;
    if ((mCommandTrigger = url.pathname.match(/^\/api\/command-triggers\/([^/]+)\/conflicts$/))) {
      const larkAppId = decodeURIComponent(mCommandTrigger[1]);
      if (req.method === 'GET') {
        const upstream = await proxyToDaemon(larkAppId, `/api/command-triggers/conflicts${url.search}`, { method: 'GET' });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }
    if ((mCommandTrigger = url.pathname.match(/^\/api\/command-triggers\/([^/]+)\/chats\/([^/]+)$/))) {
      const larkAppId = decodeURIComponent(mCommandTrigger[1]);
      const chatId = decodeURIComponent(mCommandTrigger[2]);
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        const upstream = await proxyToDaemon(larkAppId, `/api/command-triggers/chats/${encodeURIComponent(chatId)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }
    if ((mCommandTrigger = url.pathname.match(/^\/api\/command-triggers\/([^/]+)$/))) {
      const larkAppId = decodeURIComponent(mCommandTrigger[1]);
      if (req.method === 'GET') {
        const upstream = await proxyToDaemon(larkAppId, '/api/command-triggers', { method: 'GET' });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        const upstream = await proxyToDaemon(larkAppId, '/api/command-triggers', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }

    let mGroupMembersDisplay: RegExpMatchArray | null;
    if (req.method === 'GET' && (mGroupMembersDisplay = url.pathname.match(/^\/api\/groups\/([^/]+)\/([^/]+)\/members-display$/))) {
      let larkAppId: string;
      let chatId: string;
      try {
        larkAppId = decodeURIComponent(mGroupMembersDisplay[1]);
        chatId = decodeURIComponent(mGroupMembersDisplay[2]);
      } catch (err) {
        if (err instanceof URIError) return jsonRes(res, 400, { ok: false, error: 'invalid_url_encoding' });
        throw err;
      }
      const upstream = await proxyToDaemon(larkAppId, `/api/groups/${encodeURIComponent(chatId)}/members-display`, { method: 'GET' });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // ─── Profiles (aggregate/proxy to daemon) ─────────────────────────────
    // ─── 会议角色预设（私有 API：不在 PUBLIC_READ_PATHS，未认证已被 401） ───
    if (url.pathname === '/api/vc-meeting/consumer-profiles') {
      if (req.method === 'GET') {
        const out = await handleVcMeetingConsumerProfilesGet(vcMeetingConsumerProfilesApiDeps());
        return jsonRes(res, out.status, out.body);
      }
      if (req.method === 'PUT') {
        if (!authed) return jsonRes(res, 403, { ok: false, error: 'host_management_required' });
        let parsed: unknown;
        try {
          parsed = await readJsonBody(req);
        } catch {
          return jsonRes(res, 400, { ok: false, error: 'bad_json' });
        }
        const out = await handleVcMeetingConsumerProfilesPut(parsed, vcMeetingConsumerProfilesApiDeps());
        return jsonRes(res, out.status, out.body);
      }
      return jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    }

    // 按 bot 手动触发的开放平台前置配置（开权限 + 订 VC 事件 + 补 larkCliProfile）。
    // 私有 API，同样不在 PUBLIC_READ_PATHS。做成显式动作而不是随勾选自动跑：
    // 「接收会议事件」默认就是开的，没有 off→on 跃迁可挂；页面加载时对整个 fleet
    // 跑一遍则是几十上百次开放平台调用。
    if (url.pathname === '/api/vc-meeting/bot-preflight') {
      if (req.method !== 'POST') return jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const appId = (parsed as { appId?: unknown } | null)?.appId;
      if (typeof appId !== 'string' || !appId.trim()) {
        return jsonRes(res, 400, { ok: false, error: 'missing_appId' });
      }
      const out = await preflightVcMeetingBot(appId);
      if (out.ok) return jsonRes(res, 200, { ok: true });
      return jsonRes(res, 400, { ok: false, error: out.error, feishuLoginQr: out.feishuLoginQr });
    }

    // 「一键修复开放平台 redirect 白名单」批量入口：一次扫码，把全部（或 body 里
    // 点名的）存量 bot 的回调白名单补齐。白名单缺失是 authorize 的硬失败（20029），
    // 而存量 bot 今天没有任何自愈路径会去补它 —— 所以做成显式动作。
    // 私有 API，同样不在 PUBLIC_READ_PATHS，未认证已被 decideDashboardAuth 401。
    if (url.pathname === '/api/open-platform/repair-redirects') {
      if (req.method !== 'POST') return jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const rawAppIds = (parsed as { appIds?: unknown } | null)?.appIds;
      let appIds: string[] | undefined;
      if (rawAppIds !== undefined && rawAppIds !== null) {
        if (!Array.isArray(rawAppIds) || rawAppIds.some(id => typeof id !== 'string')) {
          return jsonRes(res, 400, { ok: false, error: 'invalid_appIds' });
        }
        appIds = rawAppIds as string[];
      }
      const out = await repairOpenPlatformRedirects({ appIds });
      if (out.ok) return jsonRes(res, 200, { ok: true, results: out.results, wanted: out.wanted });
      // 已有一批在跑 → 409（single-flight 在 service 侧，见 open-platform-redirect-repair.ts）：
      // 用户点两下不该排队等上一批跑完，也不该让两批抢同一份 session/csrf。
      if (out.reason === 'in_flight') {
        return jsonRes(res, 409, { ok: false, errorCode: 'repair_in_flight', message: out.message });
      }
      // 缺登录态不是错误，是「还差一步」：回 200 让前端走已有的扫码流程
      //（POST /api/feishu-login/start + GET /api/feishu-login/status）后重试，
      // 与 VC preflight 遇到同类失败时弹二维码是同一套登录态。
      if (out.reason === 'login_required') {
        return jsonRes(res, 200, { ok: false, errorCode: 'feishu_login_required', message: out.message });
      }
      return jsonRes(res, 502, { ok: false, errorCode: out.reason, message: out.message });
    }

    if (req.method === 'GET' && url.pathname === '/api/role-profiles') {
      type RoleProfileAggregate = {
        profileId: string;
        entryCount: number;
        updatedAt: number | null;
        botEntries: Array<{ larkAppId: string; hasEntry: boolean }>;
      };
      const merged = new Map<string, RoleProfileAggregate>();
      const hasBotScope = url.searchParams.has('bot');
      const requestedBot = url.searchParams.get('bot')?.trim() ?? '';
      if (hasBotScope && !requestedBot) return jsonRes(res, 400, { ok: false, error: 'bot_required' });
      const scopedDaemon = hasBotScope ? registry.getByAppId(requestedBot) : undefined;
      // 无参数保持角色管理页的全 fleet 聚合；Bot Defaults 只关心当前 appId，
      // 用 ?bot= 把 N 个 daemon 的扇出缩成一个。离线/未知 Bot 与旧聚合的单节点
      // 失败语义一致：返回空列表，而不是让整页报错。
      const daemons = hasBotScope ? (scopedDaemon ? [scopedDaemon] : []) : registry.list();
      await Promise.all(daemons.map(async d => {
        try {
          const r = await fetchDaemonIpc(d.ipcPort, '/api/role-profiles', {
            signal: AbortSignal.timeout(ROLE_PROFILE_IPC_TIMEOUT_MS),
          });
          if (!r.ok) return;
          const j = await r.json() as { profiles?: any[]; larkAppId?: string };
          for (const p of j.profiles ?? []) {
            if (typeof p.profileId !== 'string') continue;
            const cur: RoleProfileAggregate = merged.get(p.profileId) ?? { profileId: p.profileId, entryCount: 0, updatedAt: null, botEntries: [] };
            cur.entryCount = Math.max(cur.entryCount, typeof p.entryCount === 'number' ? p.entryCount : 0);
            if (typeof p.updatedAt === 'number') cur.updatedAt = cur.updatedAt === null ? p.updatedAt : Math.max(cur.updatedAt, p.updatedAt);
            const larkAppId = j.larkAppId ?? d.larkAppId;
            if (!cur.botEntries.some(entry => entry.larkAppId === larkAppId)) {
              cur.botEntries.push({ larkAppId, hasEntry: p.hasCurrentBotEntry === true });
            }
            merged.set(p.profileId, cur);
          }
        } catch { /* skip offline/bad daemon */ }
      }));
      return jsonRes(res, 200, {
        profiles: [...merged.values()]
          .map(p => ({
            ...p,
            entryCount: Math.max(p.entryCount, p.botEntries.filter(entry => entry.hasEntry).length),
          }))
          .sort((a, b) => a.profileId.localeCompare(b.profileId)),
      });
    }

    let mRoleProfileApply: RegExpMatchArray | null;
    if (req.method === 'POST' && (mRoleProfileApply = url.pathname.match(/^\/api\/role-profiles\/([^/]+)\/apply$/))) {
      const profileId = decodeURIComponent(mRoleProfileApply[1]);
      if (!isValidRoleProfileId(profileId)) return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id' });
      let raw = '{}';
      let parsed: { larkAppId?: unknown };
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        raw = Buffer.concat(chunks).toString('utf8') || '{}';
        parsed = JSON.parse(raw);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const larkAppId = typeof parsed.larkAppId === 'string' ? parsed.larkAppId : '';
      if (!larkAppId) return jsonRes(res, 400, { ok: false, error: 'larkAppId_required' });
      const upstream = await proxyToDaemon(larkAppId, `/api/role-profiles/${encodeURIComponent(profileId)}/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: raw,
      });
      const upstreamText = await upstream.text();
      let upstreamJson: any = null;
      try { upstreamJson = JSON.parse(upstreamText); } catch { /* leave null */ }
      // 只有真正改写了角色文件（changed:true）才失效缓存：preview、被拒
      // （chat_role_exists）、missing_entry 都不动 hasRole，跟着失效只会白白
      // 打穿 30s 快照、把 PR 的 fan-out 优化抵消掉（判定在 roleWriteShouldInvalidate）。
      if (roleWriteShouldInvalidate(upstream.ok, upstreamJson)) groupsMatrixSnapshot.invalidate();
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(upstreamText);
      return;
    }

    let mRoleProfileEntry: RegExpMatchArray | null;
    if ((mRoleProfileEntry = url.pathname.match(/^\/api\/role-profiles\/([^/]+)\/([^/]+)$/))) {
      const profileId = decodeURIComponent(mRoleProfileEntry[1]);
      const larkAppId = decodeURIComponent(mRoleProfileEntry[2]);
      if (!isValidRoleProfileId(profileId)) return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id' });
      if (req.method === 'GET') {
        const upstream = await proxyToDaemon(larkAppId, `/api/role-profiles/${encodeURIComponent(profileId)}/${encodeURIComponent(larkAppId)}`, { method: 'GET' });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        const upstream = await proxyToDaemon(larkAppId, `/api/role-profiles/${encodeURIComponent(profileId)}/${encodeURIComponent(larkAppId)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
      if (req.method === 'DELETE') {
        const upstream = await proxyToDaemon(larkAppId, `/api/role-profiles/${encodeURIComponent(profileId)}/${encodeURIComponent(larkAppId)}`, { method: 'DELETE' });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }
    }

    let mRoleProfile: RegExpMatchArray | null;
    if (req.method === 'GET' && (mRoleProfile = url.pathname.match(/^\/api\/role-profiles\/([^/]+)$/))) {
      const profileId = decodeURIComponent(mRoleProfile[1]);
      if (!isValidRoleProfileId(profileId)) return jsonRes(res, 400, { ok: false, error: 'invalid_role_profile_id' });
      type RoleProfileEntryAggregate = {
        profileId: string;
        larkAppId: string;
        content: string;
        byteLength: number;
        updatedAt: number | null;
      };
      const byBot = new Map<string, RoleProfileEntryAggregate>();
      await Promise.all(registry.list().map(async d => {
        try {
          const r = await fetchDaemonIpc(
            d.ipcPort,
            `/api/role-profiles/${encodeURIComponent(profileId)}`,
          );
          if (!r.ok) return;
          const j = await r.json() as { entries?: any[] };
          for (const entry of j.entries ?? []) {
            if (typeof entry.larkAppId !== 'string' || typeof entry.content !== 'string') continue;
            const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : null;
            const current = byBot.get(entry.larkAppId);
            if (current && (current.updatedAt ?? 0) > (updatedAt ?? 0)) continue;
            byBot.set(entry.larkAppId, {
              profileId,
              larkAppId: entry.larkAppId,
              content: entry.content,
              byteLength: typeof entry.byteLength === 'number' ? entry.byteLength : Buffer.byteLength(entry.content, 'utf-8'),
              updatedAt,
            });
          }
        } catch { /* skip */ }
      }));
      const entries = [...byBot.values()].sort((a, b) => a.larkAppId.localeCompare(b.larkAppId));
      return jsonRes(res, 200, { profileId, entries });
    }

    let m2: RegExpMatchArray | null;
    if (req.method === 'POST' && (m2 = url.pathname.match(/^\/api\/groups\/([^/]+)\/add-bots$/))) {
      const chatId = decodeURIComponent(m2[1]);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8') || '{}';
      const result = await addBotsToGroup(chatId, raw, groupsActionDeps);
      return writeHandlerResult(res, result);
    }

    let mGroupMessages: RegExpMatchArray | null;
    if ((mGroupMessages = url.pathname.match(/^\/api\/groups\/([^/]+)\/messages\/([^/]+)(\/recall)?$/))) {
      const chatId = decodeURIComponent(mGroupMessages[1]);
      const appId = decodeURIComponent(mGroupMessages[2]);
      const recall = !!mGroupMessages[3];
      if (req.method !== (recall ? 'POST' : 'GET')) return jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
      let body: string | undefined;
      if (recall) {
        try { body = JSON.stringify(await readJsonBody(req)); }
        catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      }
      const upstream = await proxyToDaemon(appId,
        `/api/groups/${encodeURIComponent(chatId)}/messages${recall ? '/recall' : url.search}`, {
          method: req.method,
          ...(body ? { headers: { 'content-type': 'application/json' }, body } : {}),
        });
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
      return;
    }

    // Disband a chat. Body: `{ larkAppId }` — the bot whose daemon should
    // perform the delete. See `dashboard/groups-action-helpers.ts:disbandGroup`.
    let mDisband: RegExpMatchArray | null;
    if (req.method === 'POST' && (mDisband = url.pathname.match(/^\/api\/groups\/([^/]+)\/disband$/))) {
      const chatId = decodeURIComponent(mDisband[1]);
      let parsed: unknown;
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const result = await disbandGroup(chatId, parsed, groupsActionDeps);
      return writeHandlerResult(res, result);
    }

    // Make selected bots leave a chat. Body: `{ larkAppIds: string[] }`. See
    // `dashboard/groups-action-helpers.ts:leaveGroup` for membership probe +
    // cascade-close semantics.
    let mLeave: RegExpMatchArray | null;
    if (req.method === 'POST' && (mLeave = url.pathname.match(/^\/api\/groups\/([^/]+)\/leave$/))) {
      const chatId = decodeURIComponent(mLeave[1]);
      let parsed: unknown;
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const result = await leaveGroup(chatId, parsed, groupsActionDeps);
      return writeHandlerResult(res, result);
    }

    // Host integrations can select one exact configured bot for the write;
    // the daemon still enforces membership before calling Lark.
    let mRename: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mRename = url.pathname.match(/^\/api\/groups\/([^/]+)\/name\/([^/]+)$/))) {
      const chatId = decodeURIComponent(mRename[1]);
      const appId = decodeURIComponent(mRename[2]);
      let parsed: unknown;
      try {
        parsed = await readJsonBody(req, 4_096);
      } catch (error) {
        const tooLarge = error instanceof DashboardJsonBodyTooLargeError;
        return jsonRes(res, tooLarge ? 413 : 400, {
          ok: false,
          error: tooLarge ? 'body_too_large' : 'bad_json',
        });
      }
      const result = await renameGroup(chatId, appId, JSON.stringify(parsed) || '{}', groupsActionDeps);
      return writeHandlerResult(res, result);
    }

    // ─── Oncall bindings (per chat × bot) ────────────────────────────────────
    // External: PUT/DELETE /api/groups/:chatId/oncall/:larkAppId
    // Internal: PUT/DELETE /api/oncall/:chatId (on the named bot's daemon).
    let mOncall: RegExpMatchArray | null;
    if ((mOncall = url.pathname.match(/^\/api\/groups\/([^/]+)\/oncall\/([^/]+)$/))) {
      const chatId = decodeURIComponent(mOncall[1]);
      const appId = decodeURIComponent(mOncall[2]);
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        const result = await bindOncall(chatId, appId, raw, groupsActionDeps);
        return writeHandlerResult(res, result);
      }
      if (req.method === 'DELETE') {
        const result = await unbindOncall(chatId, appId, groupsActionDeps);
        return writeHandlerResult(res, result);
      }
    }

    // 只读单群拓扑（不在 PUBLIC_READ_PATHS，匿名访问已被全局 gate 401）。
    let mChatMode: RegExpMatchArray | null;
    if (req.method === 'GET' && (mChatMode = url.pathname.match(/^\/api\/groups\/([^/]+)\/chat-mode\/([^/]+)$/))) {
      const result = await getChatModeForGroup(
        decodeURIComponent(mChatMode[1]), decodeURIComponent(mChatMode[2]), groupsActionDeps,
      );
      return writeHandlerResult(res, result);
    }

    let mReplyMode: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mReplyMode = url.pathname.match(/^\/api\/groups\/([^/]+)\/reply-mode\/([^/]+)$/))) {
      let body: unknown;
      try { body = await readJsonBody(req, 4096); }
      catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const result = await setReplyModeForGroup(
        decodeURIComponent(mReplyMode[1]), decodeURIComponent(mReplyMode[2]),
        JSON.stringify(body), groupsActionDeps,
      );
      return writeHandlerResult(res, result);
    }

    let mChatPolicy: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mChatPolicy = url.pathname.match(/^\/api\/groups\/([^/]+)\/chat-policy\/([^/]+)$/))) {
      let body: unknown;
      try { body = await readJsonBody(req, 4096); }
      catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const result = await setGroupChatPolicyForGroup(
        decodeURIComponent(mChatPolicy[1]), decodeURIComponent(mChatPolicy[2]),
        JSON.stringify(body), groupsActionDeps,
      );
      return writeHandlerResult(res, result);
    }

    let mIdleClose: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mIdleClose = url.pathname.match(/^\/api\/groups\/([^/]+)\/idle-close\/([^/]+)$/))) {
      let body: unknown;
      try { body = await readJsonBody(req, 4096); }
      catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const result = await setIdleCloseForGroup(
        decodeURIComponent(mIdleClose[1]), decodeURIComponent(mIdleClose[2]),
        JSON.stringify(body), groupsActionDeps,
      );
      return writeHandlerResult(res, result);
    }

    let mCardMode: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mCardMode = url.pathname.match(/^\/api\/groups\/([^/]+)\/card-mode\/([^/]+)$/))) {
      let body: unknown;
      try { body = await readJsonBody(req, 4096); }
      catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const result = await setCardModeForGroup(
        decodeURIComponent(mCardMode[1]), decodeURIComponent(mCardMode[2]),
        JSON.stringify(body), groupsActionDeps,
      );
      return writeHandlerResult(res, result);
    }

    let mSerialInput: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mSerialInput = url.pathname.match(/^\/api\/groups\/([^/]+)\/serial-input\/([^/]+)$/))) {
      let body: unknown;
      try { body = await readJsonBody(req, 4096); }
      catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const result = await setSerialInputForGroup(
        decodeURIComponent(mSerialInput[1]), decodeURIComponent(mSerialInput[2]),
        JSON.stringify(body), groupsActionDeps,
      );
      return writeHandlerResult(res, result);
    }

    let mDefaultModels: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mDefaultModels = url.pathname.match(/^\/api\/groups\/([^/]+)\/default-models\/([^/]+)$/))) {
      let body: unknown;
      try { body = await readJsonBody(req, 4096); }
      catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const result = await setDefaultModelsForGroup(
        decodeURIComponent(mDefaultModels[1]), decodeURIComponent(mDefaultModels[2]),
        JSON.stringify(body), groupsActionDeps,
      );
      return writeHandlerResult(res, result);
    }

    let mPinStreamingCard: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mPinStreamingCard = url.pathname.match(/^\/api\/groups\/([^/]+)\/pin-streaming-card\/([^/]+)$/))) {
      const chatId = decodeURIComponent(mPinStreamingCard[1]);
      const appId = decodeURIComponent(mPinStreamingCard[2]);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8') || '{}';
      const result = await setPinStreamingCardForGroup(chatId, appId, raw, groupsActionDeps);
      return writeHandlerResult(res, result);
    }

    // ─── Per-bot defaults (Bot Defaults tab) ─────────────────────────────────
    // GET  /api/bots                         — fan out to each daemon, return
    //                                          [{larkAppId, botName, defaultOncall, ...}]
    // 各配置项的写入走 PUT /api/bots/:appId/<field>，逐项代理到该 bot 的 daemon

    if (req.method === 'GET' && url.pathname === '/api/bots') {
      let snapshot: BotDefaultsConfigSnapshot;
      try {
        snapshot = readBotDefaultsConfigSnapshot();
      } catch (error) {
        // Only the registry's proven-absent classification is an empty fleet.
        // Pinned-missing, unreadable, half-written or invalid files stay visible.
        if (error instanceof BotConfigNotFoundError) {
          snapshot = { configs: [], raw: [], botIndexByConfig: new Map() };
        } else {
          return jsonRes(res, 500, { ok: false, error: 'bot_config_unavailable' });
        }
      }
      const configs = snapshot.configs;
      const rawConfigs = snapshot.raw;
      const agentFields = configuredBotAgentFields(configs);
      // brand 是 bots.json 的 per-bot 字段（DaemonRegistry 心跳态不带它），
      // 从同一份配置快照按 appId 补进每个 descriptor, 供前端派生飞书后台深链 host;
      // 缺配置时前端 normalizeBrand 兜底 feishu。
      const brandByAppId = configuredBrands(configs);
      const transportModeByAppId = configuredTransportModes(configs);
      const revertDirectPending = configuredRevertDirectPending(rawConfigs ?? []);
      // 保存的零注入模式也要带进在线描述符：当某个 Bot 的 oncall IPC 非 2xx/抛异常时，
      // 错误行走 botDefaultsPayload(d, undefined, error)，只能从 d 回退到磁盘值，
      // 否则前端把缺失值当 default，会把「已同步」误锁成「未同步」。
      const promptInjectionByAppId = new Map<string, 'none' | 'default'>();
      const compiledWikiByAppId = new Map<string, import('./core/wiki/index.js').CompiledWikiConfig>();
      for (const cfg of configs) {
        if (cfg.promptInjection === 'none' || cfg.promptInjection === 'default') {
          promptInjectionByAppId.set(cfg.larkAppId, cfg.promptInjection);
        }
        if (cfg.compiledWiki) {
          compiledWikiByAppId.set(cfg.larkAppId, cfg.compiledWiki);
        }
      }
      const onlineBots = [...registry.list()]
        .map(b => withConfiguredCliId(b, agentFields))
        .map(b => ({
          ...b,
          brand: brandByAppId.get(b.larkAppId),
          transportMode: transportModeByAppId.get(b.larkAppId),
          revertDirectPending: revertDirectPending.has(b.larkAppId),
          promptInjection: promptInjectionByAppId.get(b.larkAppId),
          compiledWiki: compiledWikiByAppId.get(b.larkAppId),
        }))
        .sort((a, b) => a.botIndex - b.botIndex);
      const onlineOut = await Promise.all(onlineBots.map(async d => {
        try {
          const result = await daemonIpcReadCache.read(
            d.ipcPort,
            '/api/bot-default-oncall',
            JSON.stringify([d.bootInstanceId, d.pid, d.startedAt]),
            async () => {
              const r = await fetchDaemonIpc(d.ipcPort, '/api/bot-default-oncall', {
                signal: AbortSignal.timeout(BOT_DEFAULTS_IPC_TIMEOUT_MS),
              });
              if (!r.ok) return { ok: false as const, status: r.status };
              return { ok: true as const, json: await r.json() as any };
            },
          );
          if (!result.ok) {
            return { ...botDefaultsPayload(d, undefined, `http_${result.status}`, { hostOwner: legacyAuthed }), botIndex: d.botIndex };
          }
          const j = result.json;
          return { ...botDefaultsPayload(mergeBotOncallFields(d, j), j, undefined, { hostOwner: legacyAuthed }), botIndex: d.botIndex };
        } catch (e: any) {
          return { ...botDefaultsPayload(d, undefined, e?.message ?? String(e), { hostOwner: legacyAuthed }), botIndex: d.botIndex };
        }
      }));
      const recoveryRows = await configuredBotDefaultsRecoveryRows(
        new Set(onlineBots.map(bot => bot.larkAppId)),
        snapshot,
        { hostOwner: legacyAuthed },
      );
      const out = [...onlineOut, ...recoveryRows]
        .sort((a, b) => Number(a.botIndex ?? Number.MAX_SAFE_INTEGER) - Number(b.botIndex ?? Number.MAX_SAFE_INTEGER));
      // A scoped status token gets a positive-allow-list projection of the FINAL
      // aggregate, covering both online daemon rows and offline recovery rows.
      // Every legacy/platform identity keeps the pre-existing full payload.
      return jsonRes(res, 200, { bots: isApiTokenRequest ? out.map(botStatusPayload) : out });
    }

    let mBotQuotaFallback: RegExpMatchArray | null;
    if (req.method === 'PUT' && (mBotQuotaFallback = url.pathname.match(/^\/api\/bots\/([^/]+)\/quota-fallback$/))) {
      const appId = decodeURIComponent(mBotQuotaFallback[1]);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8') || '{}';
      if (registry.getByAppId(appId)) {
        const upstream = await proxyToDaemon(appId, `/api/bot-quota-fallback`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(await upstream.text());
        return;
      }

      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
        body = parsed;
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      try {
        // Establish the authoritative bots.json path even if a caller reaches
        // this recovery endpoint before the Bot Config page's GET /api/bots.
        loadBotConfigs();
        const result = await rmwBotEntry<
          | { ok: true; config: QuotaFallbackBotConfig | null }
          | { ok: false; error: string; reason?: string; cycle?: string[] }
        >(appId, (entry, all) => {
          if (body.enabled !== true) {
            delete entry.quotaFallbackBot;
            const cycle = findQuotaFallbackCycles(all)[0];
            return cycle
              ? { write: false, result: { ok: false as const, error: 'quota_fallback_cycle', cycle } }
              : { write: true, result: { ok: true as const, config: null } };
          }
          const normalized = normalizeQuotaFallbackBotConfig(body, appId);
          if (!normalized.config) {
            return {
              write: false,
              result: { ok: false as const, error: 'invalid_quota_fallback', reason: normalized.error },
            };
          }
          const target = all.find(candidate =>
            candidate?.larkAppId === normalized.config!.targetAppId
            && isQuotaFallbackTargetEligible(candidate)
            && candidate?.activationPending !== true
            && candidate?.activationDeactivating === undefined
            && candidate?.activationStarting === undefined
            && candidate?.activationCommitted === undefined,
          );
          if (!target) {
            return { write: false, result: { ok: false as const, error: 'quota_fallback_target_not_local' } };
          }
          entry.quotaFallbackBot = normalized.config;
          const cycle = findQuotaFallbackCycles(all)[0];
          return cycle
            ? { write: false, result: { ok: false as const, error: 'quota_fallback_cycle', cycle } }
            : { write: true, result: { ok: true as const, config: normalized.config } };
        });
        if (!result.ok) return jsonRes(res, 400, { ok: false, error: result.reason });
        if (!result.result.ok) {
          return jsonRes(res, result.result.error === 'quota_fallback_cycle' ? 409 : 400, result.result);
        }
        return jsonRes(res, 200, {
          ok: true,
          quotaFallbackBot: result.result.config,
          restartRequired: true,
        });
      } catch (error: any) {
        return jsonRes(res, 500, { ok: false, error: 'quota_fallback_save_failed', reason: error?.message ?? String(error) });
      }
    }

    // 纯转发 `/api/bots/:appId/<x>` → daemon IPC，表驱动（见 dashboard/daemon-proxy-routes.ts）。
    // 这里是原先那批手写块里最大一簇的起点。原先各块之间穿插着 oncall-service-secret、
    // /api/fs/list、/api/dsh/profiles、/api/feed-groups/*（以及 blocked-users / grants 三块之后的
    // vc-meeting、role-profiles、groups/*、GET /api/bots），它们的 path 与表内每一条都互斥，
    // 所以在此一次性匹配整张表与原先的穿插排布先后等价。新增穿插路由时别让它的 path 与表内条目重叠。
    // 会话环境变量（全局层 / Bot 层 / 运行中会话实际环境 / tmux server 全局环境）。
    // 原文查看与 tmux server 改动只给本机 owner（legacyAuthed），见 dashboard/session-env-api.ts。
    if (await handleSessionEnvRoute(req, res, url, {
      canReveal: legacyAuthed,
      providerMachineHost: {
        fleetConfigured: fleetBotsConfigured,
        request: (path, init) => wecom.machineEnvironment(path, init),
      },
      daemons: () => registry.list(),
      proxyToDaemon,
      readJsonBody: body => readJsonBody(body),
      applyGlobalOps: ops => applyGlobalSessionEnvOps(ops, {
        botsPath: resolveBotsConfigFile(),
        loadBots: () => existsSync(resolveBotsConfigFile()) ? loadBotConfigs() : [],
        daemonBackendType: config.daemon.backendType,
      }),
      jsonRes,
    })) return;

    if (await handleBotWorkspaceAgentsApi(req, res, url, {
      hostAdmin: legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
      identity: requestIdentity,
      csrfTokens: controlCsrfTokens,
      getBot: appId => loadBotConfigs().find(bot => bot.larkAppId === appId),
    })) return;
    if (await handleTriggerUserAuthProxy(req, res, url, daemonProxyDeps, requestIdentity, controlCsrfTokens)) return;
    if (await handleSchedulePersonalRunAuthorizationProxy(req, res, url, daemonProxyDeps, requestIdentity, controlCsrfTokens, !!readPlatformBinding())) return;
    if (await handleOncallImprovementProxy(req, res, url, daemonProxyDeps, requestIdentity, controlCsrfTokens,
      activeToken && parseCookie(req.headers.cookie) === activeToken ? process.env.BOTMUX_ONCALL_PERSONAL_APP_ID : undefined)) return;
    if (await handleBotMemoryProxy(req, res, url, daemonProxyDeps, requestIdentity, controlCsrfTokens)) return;
    if (await handleDaemonProxyRoute(BOT_PROXY_ROUTES, req, res, url, {
      ...daemonProxyDeps,
      isLegacyOwner: legacyAuthed,
    })) return;

    // GET  /api/bots/:appId/slash-commands — native Lark slash-command catalog.
    // POST /api/bots/:appId/slash-commands/{sync,sync-one,delete} — writes go
    // through the P1-11 control gate (same-origin + session-bound CSRF ticket).
    // 不走纯转发表：写操作必须挂控制类门禁，path 与表内条目互斥。
    if (await handleNativeSlashCommandsProxy(req, res, url, {
      identity: requestIdentity,
      csrfTokens: controlCsrfTokens,
      proxy: proxyToDaemon,
    })) return;

    if (await handleOncallServiceSecret(req, res, url, { identity: requestIdentity, csrfTokens: controlCsrfTokens })) return;

    // GET /api/fs/list?path=… — read-only directory listing for the sandbox-paths
    // tree picker. Not bot-specific (the filesystem is shared with this host's
    // daemons — the dashboard process runs on the SAME machine), so serve it
    // locally instead of proxying. Returns immediate child directories only.
    if (handleHostFilesystemListRoute(req, res, url, { legacyOwner: legacyAuthed, listDir: listDirLocally })) return;

    // GET /api/dsh/profiles — list available DSH profiles under ~/.dsh/profiles/
    if (req.method === 'GET' && url.pathname === '/api/dsh/profiles') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ profiles: listDshProfiles() }));
      return;
    }

    // POST /api/dsh/profiles — create a new DSH profile with default base plugins
    if (req.method === 'POST' && url.pathname === '/api/dsh/profiles') {
      if (!legacyAuthed) return jsonRes(res, 403, { ok: false, error: 'legacy_owner_required' });
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8') || '{}';
      let body: { name?: string } = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      const name = (body.name ?? '').trim();
      if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_name' }));
        return;
      }
      try {
        const created = createDshProfile(name);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, name: created }));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
      }
      return;
    }

    // Native Feishu/Lark conversation labels (feed groups). These APIs are
    // user-token-only, so the frontend pins subsequent create/assign calls to
    // the same app whose OAuth token produced this list.
    if (req.method === 'GET' && url.pathname === '/api/feed-groups/auth-url') {
      const appId = url.searchParams.get('larkAppId') ?? '';
      let bot: BotConfig | undefined;
      try { bot = loadBotConfigs().find(item => !item.apiOnly && (!appId || item.larkAppId === appId)); }
      catch { /* handled below */ }
      if (!bot) return jsonRes(res, 404, { ok: false, error: 'bot_not_found' });
      try { bot = withFeedGroupOwner(bot); }
      catch (error) {
        const e = error as FeedGroupApiError;
        return jsonRes(res, e.status, { ok: false, error: e.code, message: e.message });
      }
      syncHostedOAuthTransport(bot);
      const { authUrl } = generateAuthUrl(
        bot.larkAppId,
        bot.larkAppSecret,
        normalizeBrand(bot.brand),
        [...FEED_GROUP_SCOPES],
        // 标签属于 owner 个人的收件箱，授权归属写明本人。
        bot.ownerOpenId,
        bot.openApiBaseUrl,
        // Standalone Dashboard has no startup bot registry sync; pass the
        // keyless assertion explicitly so empty appSecret is not misread as hosted.
        bot.clientAssertion,
      );
      return jsonRes(res, 200, { ok: true, larkAppId: bot.larkAppId, authUrl });
    }

    if (req.method === 'POST' && url.pathname === '/api/feed-groups/oauth-callback') {
      let body: { callbackUrl?: unknown };
      try { body = await readJsonBody(req) as { callbackUrl?: unknown }; }
      catch { return jsonRes(res, 400, { ok: false, error: 'bad_json' }); }
      const callbackUrl = typeof body.callbackUrl === 'string' ? body.callbackUrl.trim() : '';
      if (!isCallbackUrl(callbackUrl)) {
        return jsonRes(res, 400, { ok: false, error: 'invalid_callback_url', message: '请粘贴完整的 127.0.0.1 OAuth 回调 URL。' });
      }
      // A different Dashboard process may receive the callback from the one
      // that generated the link. The pending file carries only appId, never
      // hbt or AppSecret; the shared consumer assembles the current transport.
      const message = await consumeDashboardOAuthCallback({
        callbackUrl, loadConfigs: loadBotConfigs, consume: handleCallbackUrl,
      });
      const ok = typeof message === 'string' && message.startsWith('✅');
      return jsonRes(res, ok ? 200 : 400, { ok, error: ok ? undefined : 'oauth_exchange_failed', message });
    }

    if (req.method === 'GET' && url.pathname === '/api/feed-groups') {
      const requestedAppId = url.searchParams.get('larkAppId') ?? '';
      let bots: BotConfig[];
      try { bots = loadBotConfigs().filter(bot => !bot.apiOnly); }
      catch { return jsonRes(res, 500, { ok: false, error: 'bot_config_unavailable' }); }
      const ordered = requestedAppId
        ? [...bots.filter(bot => bot.larkAppId === requestedAppId), ...bots.filter(bot => bot.larkAppId !== requestedAppId)]
        : bots;
      let loginRequired = false;
      // 第一个真正需要用户 OAuth 的 bot：多 bot 混合失败时（如 A 是应用 scope
      // 错误 99991672、B 是 user token 过期 99991677），前端必须拿这个 id 去
      // 请求 auth-url，否则 auth-url 默认选配置顺序第一的 bot（A），给修不好的
      // 应用配置问题重复发起 OAuth。
      let loginAppId = '';
      let lastUpstreamError: FeedGroupApiError | undefined;
      for (const bot of ordered) {
        try {
          const groups = await listFeedGroups(withFeedGroupOwner(bot));
          return jsonRes(res, 200, { ok: true, larkAppId: bot.larkAppId, groups });
        } catch (error) {
          // 只有「owner 用户授权失效/不足、重新走用户 OAuth 可修复」的错误才归一
          // 为 user_login_required（99991677/99991679/20005/条件性 99991668/
          // 直接 401/本地无 token）。应用 scope 未开通（99991672/20027）、
          // HTTP 403 资源权限、畸形目录等不进此分支。
          if (isFeedGroupUserAuthError(error)) {
            loginRequired = true;
            if (!loginAppId) loginAppId = bot.larkAppId;
            continue;
          }
          if (error instanceof FeedGroupApiError) lastUpstreamError = error;
          if (requestedAppId && bot.larkAppId === requestedAppId) {
            const e = error as FeedGroupApiError;
            // 非用户授权类的上游 401/403 不能原样透传成 Dashboard 401：SPA 全局
            // fetch 包装会把未标记 scope 的 401 判成 Dashboard 登录失效并弹遮罩。
            // 这类上游权限/网关失败统一映射 502，原始 code/message 保留在体里。
            const upstreamStatus = e.status === 401 || e.status === 403 ? 502 : (e.status ?? 502);
            return jsonRes(res, upstreamStatus, {
              ok: false,
              error: e.code ?? 'feed_group_list_failed',
              message: e.message,
            });
          }
        }
      }
      // 这个 401 是「飞书标签的 owner 用户授权」缺失/失效，Dashboard 登录本身
      // 有效；打 scope 让 SPA 全局 fetch 包装不要弹 Dashboard 登录失效遮罩
      // （见 fetch-auth-guard）。loginAppId 供前端把 auth-url 指向正确的 bot。
      if (loginRequired) {
        res.setHeader('x-botmux-auth-scope', 'feishu-user');
        return jsonRes(res, 401, {
          ok: false,
          error: 'user_login_required',
          message: '尚未获得飞书标签权限，请点击「立即授权」按钮进行授权。',
          ...(loginAppId ? { loginAppId } : {}),
        });
      }
      // 非用户授权类失败（应用 scope 配置 99991672/20027、资源权限 403、
      // 上游响应异常等）保留原始 code/message，前端如实展示原因 + 重试，
      // 不误导成「立即授权」。
      return jsonRes(res, 503, {
        ok: false,
        error: lastUpstreamError?.code ?? 'feed_group_api_unavailable',
        message: lastUpstreamError?.message || '没有可用于读取标签的飞书机器人。',
      });
    }

    // Create a new chat — pick a creator from the user-selected larkAppIds
    // (Feishu makes the calling bot the implicit first member, so picking
    // anything else would silently add an unwanted bot). Auto-invite the
    // operator using the creator bot's pre-resolved allowedUsers — open_ids
    // are app-scoped, so creator daemon and operator open_id come from the
    // SAME bot by construction. See dashboard/operator-selector.ts.
    if (req.method === 'POST' && url.pathname === '/api/groups/create') {
      let parsed: unknown;
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        parsed = JSON.parse(raw);
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const apiOnlyIds = new Set<string>();
      try {
        for (const bot of loadBotConfigs()) {
          if (bot.apiOnly === true) apiOnlyIds.add(bot.larkAppId);
        }
      } catch { /* bots.json unavailable → rely on daemon descriptors */ }
      const plan = prepareDashboardGroupCreate(parsed, (id) => {
        const d = registry.getByAppId(id);
        return d ? { larkAppId: d.larkAppId, resolvedAllowedUsers: d.resolvedAllowedUsers ?? [] } : undefined;
      }, { isApiOnly: id => apiOnlyIds.has(id) });
      if (!plan.ok) {
        return jsonRes(res, plan.status, { ok: false, error: plan.error });
      }
      const creator = registry.getByAppId(plan.creatorLarkAppId);
      if (!creator) {
        return jsonRes(res, 503, { ok: false, error: 'no_online_daemon' });
      }
      const { autoInvited, roleProfileId, forwardBody } = plan;
      const parsedRecord = parsed as Record<string, unknown>;
      let upstream: Response;
      let upstreamText: string;
      try {
        upstream = await fetchDaemonIpc(
          creator.ipcPort,
          '/api/groups/create',
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(forwardBody) },
        );
        upstreamText = await upstream.text();
      } catch (err) {
        logger.warn(`[dashboard] POST /api/groups/create proxy failed for ${creator.larkAppId}: ${err instanceof Error ? err.message : String(err)}`);
        return jsonRes(res, 502, { ok: false, error: 'group_create_proxy_failed' });
      }
      let upstreamJson: any = null;
      try { upstreamJson = JSON.parse(upstreamText); } catch { /* leave null */ }
      if (upstreamJson && typeof upstreamJson === 'object') {
        if (roleProfileId) upstreamJson.roleProfileId = roleProfileId;
        // If Lark rejected the invite (open_id wrong scope, banned user, etc.)
        // null out autoInvitedOpenId so the frontend doesn't falsely claim
        // success — the user actually isn't a member of the new chat.
        const invalidUsers: string[] = Array.isArray(upstreamJson.invalidUserIds)
          ? upstreamJson.invalidUserIds
          : [];
        if (autoInvited && invalidUsers.includes(autoInvited)) {
          upstreamJson.autoInvitedOpenId = null;
          upstreamJson.autoInviteRejected = true;
          // ownerTransferredTo is already null from daemon (it skips transfer
          // when invitee_rejected), so nothing more to do here.
        } else {
          upstreamJson.autoInvitedOpenId = autoInvited;
        }
        const existingFeedGroupId = typeof parsedRecord.feedGroupId === 'string' ? parsedRecord.feedGroupId.trim() : '';
        const newFeedGroupName = typeof parsedRecord.newFeedGroupName === 'string' ? parsedRecord.newFeedGroupName.trim() : '';
        const feedGroupAppId = typeof parsedRecord.feedGroupAppId === 'string' ? parsedRecord.feedGroupAppId.trim() : '';
        if (upstream.ok && upstreamJson.ok && typeof upstreamJson.chatId === 'string' && (existingFeedGroupId || newFeedGroupName)) {
          try {
            const configuredFeedBot = loadBotConfigs().find(bot => bot.larkAppId === feedGroupAppId && !bot.apiOnly);
            const feedBot = configuredFeedBot ? withFeedGroupOwner(configuredFeedBot) : undefined;
            if (!feedBot) {
              upstreamJson.feedGroupError = '读取标签所用的机器人当前不可用。群聊已创建，但未加入标签。';
            } else {
              const targetId = existingFeedGroupId || await createFeedGroup(feedBot, newFeedGroupName);
              await addChatToFeedGroup(feedBot, targetId, upstreamJson.chatId);
              upstreamJson.feedGroupId = targetId;
              upstreamJson.feedGroupName = newFeedGroupName || undefined;
            }
          } catch (error) {
            upstreamJson.feedGroupError = error instanceof Error ? error.message : String(error);
          }
        }
      }
      if (upstream.ok && upstreamJson?.ok) groupsMatrixSnapshot.invalidate();
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(upstreamJson ? JSON.stringify(upstreamJson) : upstreamText);
      return;
    }

    // Dashboard「创建会话」：建飞书群 + 拉选中的 bot，然后按协作模式给各 bot 拉起/暂存
    // 一条 chat-scope 会话。一起开工=每个被选 bot 各起一条；lead 分配=只起 lead，由它
    // 在群里 @ 拉起 sub bot。in_progress=立即开跑；backlog=入待办池（parked，等激活）。
    if (req.method === 'POST' && url.pathname === '/api/sessions/create') {
      let parsed: {
        content?: unknown; larkAppIds?: unknown; mode?: unknown; column?: unknown;
        leadLarkAppId?: unknown; name?: unknown; bindWorkingDir?: unknown; images?: unknown;
        feedGroupId?: unknown; newFeedGroupName?: unknown; feedGroupAppId?: unknown;
      };
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return jsonRes(res, 400, { ok: false, error: 'bad_json' });
      }
      const content = typeof parsed.content === 'string' ? parsed.content.replace(/\s+$/u, '') : '';
      if (!content.trim()) return jsonRes(res, 400, { ok: false, error: 'empty_content' });
      const selectedIds = Array.isArray(parsed.larkAppIds)
        ? Array.from(new Set((parsed.larkAppIds as unknown[]).filter((x): x is string => typeof x === 'string')))
        : [];
      if (selectedIds.length === 0) return jsonRes(res, 400, { ok: false, error: 'larkAppIds_required' });
      const mode = parsed.mode === 'lead' ? 'lead' : parsed.mode === 'all' ? 'all' : null;
      if (!mode) return jsonRes(res, 400, { ok: false, error: 'bad_mode' });
      const column = parsed.column === 'backlog' ? 'backlog' : parsed.column === 'in_progress' ? 'in_progress' : null;
      if (!column) return jsonRes(res, 400, { ok: false, error: 'bad_column' });
      const bindWorkingDir = typeof parsed.bindWorkingDir === 'string' && parsed.bindWorkingDir.trim()
        ? parsed.bindWorkingDir.trim() : undefined;
      const name = deriveCreateGroupName(parsed.name, content);
      const parsedImages = parseDashboardImageUploads(parsed.images);
      if (!parsedImages.ok) return jsonRes(res, 400, { ok: false, error: parsedImages.error });

      // 解析 creator：lead 模式 = lead bot；一起开工 = pickCreatorForGroup 在选中里挑一个在线的。
      let creatorLarkAppId: string;
      if (mode === 'lead') {
        const leadLarkAppId = typeof parsed.leadLarkAppId === 'string' ? parsed.leadLarkAppId : '';
        if (!leadLarkAppId || !selectedIds.includes(leadLarkAppId)) {
          return jsonRes(res, 400, { ok: false, error: 'bad_lead' });
        }
        if (!registry.getByAppId(leadLarkAppId)) return jsonRes(res, 503, { ok: false, error: 'lead_offline' });
        creatorLarkAppId = leadLarkAppId;
      } else {
        const pick = pickCreatorForGroup(selectedIds, (id) => {
          const d = registry.getByAppId(id);
          return d ? { larkAppId: d.larkAppId, resolvedAllowedUsers: d.resolvedAllowedUsers ?? [] } : undefined;
        });
        if (!pick) return jsonRes(res, 503, { ok: false, error: 'no_online_daemon' });
        creatorLarkAppId = pick.creatorLarkAppId;
      }

      // creator 作用域里的操作者 open_id（首个 ou_ allowedUser）——用于邀请进群 + 转群主 + @通知。
      // 同时取 on_（union_id，租户内跨 app 稳定）做兜底邀请：lead 模式强制 creator=lead，
      // 万一 lead 的 allowlist 没有 ou_ 条目，open_id 解析不到、操作者就进不了群——union_id
      // 不受 app 作用域影响，仍能把人拉进来（createGroupWithBots 走 ownerUnionIds 通道）。
      const creatorDesc = registry.getByAppId(creatorLarkAppId)!;
      const allowed = creatorDesc.resolvedAllowedUsers ?? [];
      const userOpenId = allowed.find(u => u.startsWith('ou_'));
      const ownerUnionIds = allowed.filter(u => u.startsWith('on_'));

      // 建群（拉所有选中 bot + 邀请操作者 + 转群主 + @通知 + 可选绑 oncall 工作目录）。
      let groupResp: any = null;
      try {
        const groupUpstream = await proxyToDaemon(creatorLarkAppId, '/api/groups/create', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name,
            larkAppIds: selectedIds,
            userOpenIds: userOpenId ? [userOpenId] : [],
            ownerUnionIds,
            transferOwnerTo: userOpenId,
            notifyOwnerOpenId: userOpenId,
            bindWorkingDir,
          }),
        });
        groupResp = await groupUpstream.json().catch(() => null);
        if (!groupUpstream.ok || !groupResp?.ok || typeof groupResp.chatId !== 'string') {
          return jsonRes(res, 502, { ok: false, error: groupResp?.error ?? `group_create_http_${groupUpstream.status}` });
        }
        groupsMatrixSnapshot.invalidate();
      } catch {
        return jsonRes(res, 502, { ok: false, error: 'group_create_proxy_failed' });
      }
      const chatId: string = groupResp.chatId;
      const invalidBotIds: string[] = Array.isArray(groupResp.invalidBotIds) ? groupResp.invalidBotIds : [];
      const existingFeedGroupId = typeof parsed.feedGroupId === 'string' ? parsed.feedGroupId.trim() : '';
      const newFeedGroupName = typeof parsed.newFeedGroupName === 'string' ? parsed.newFeedGroupName.trim() : '';
      let feedGroupId = '';
      let feedGroupError = '';
      if (existingFeedGroupId || newFeedGroupName) {
        const feedGroupAppId = typeof parsed.feedGroupAppId === 'string' ? parsed.feedGroupAppId.trim() : '';
        try {
          const configuredFeedBot = loadBotConfigs().find(bot => bot.larkAppId === feedGroupAppId && !bot.apiOnly);
          const feedBot = configuredFeedBot ? withFeedGroupOwner(configuredFeedBot) : undefined;
          if (!feedBot) {
            feedGroupError = '读取标签所用的机器人当前不可用。';
          } else {
            feedGroupId = existingFeedGroupId || await createFeedGroup(feedBot, newFeedGroupName);
            await addChatToFeedGroup(feedBot, feedGroupId, chatId);
          }
        } catch (error) {
          feedGroupError = error instanceof Error ? error.message : String(error);
        }
      }

      // spawn 目标：lead 模式只有 lead；一起开工是所有成功入群的选中 bot。
      const joinedIds = selectedIds.filter(id => !invalidBotIds.includes(id) && !!registry.getByAppId(id));
      const targets = selectCreateSessionTargets(mode, joinedIds, creatorLarkAppId);
      if (targets.length === 0) {
        return jsonRes(res, 200, { ok: true, chatId, shareLink: groupResp.shareLink, spawned: [], failed: [], warning: 'no_spawn_target', feedGroupId, feedGroupError });
      }

      const bots = liveBots();
      const nameOf = (id: string) => bots.find(b => b.larkAppId === id)?.botName ?? id;
      const spawned: string[] = [];
      const failed: Array<{ larkAppId: string; error: string }> = [];
      await Promise.all(targets.map(async (appId) => {
        const role = mode === 'lead' ? 'lead' : (targets.length > 1 ? 'collab' : 'solo');
        // lead 的 coworker = 所有 sub（除自己）；collab 的 coworker = 其它并列 bot（除自己）。
        const coworkerIds = (mode === 'lead' ? joinedIds : targets).filter(id => id !== appId);
        const coworkers = coworkerIds.map(id => ({ name: nameOf(id) }));
        try {
          const up = await proxyToDaemon(appId, '/api/sessions/spawn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              chatId, content, column, role, coworkers,
              images: parsedImages.images,
              postBanner: appId === creatorLarkAppId,
              ...(allowOwnerActor ? { actor: 'owner' } : {}),
            }),
          });
          const b = await up.json().catch(() => null);
          if (up.ok && b?.ok) spawned.push(appId);
          else failed.push({ larkAppId: appId, error: b?.error ?? `http_${up.status}` });
        } catch (e: any) {
          failed.push({ larkAppId: appId, error: e?.message ?? String(e) });
        }
      }));

      return jsonRes(res, 200, {
        ok: true, chatId, shareLink: groupResp.shareLink, mode, column, spawned, failed, feedGroupId, feedGroupError,
      });
    }

    // Public SSE — relays aggregator's listener events
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
      });
      res.write('retry: 5000\n\n');
      // P1-8：这条流的寿命必须等于建立它的那次认证的寿命。建流时登记进
      // authSession→长连接索引（logout/rotate/解绑时被主动 destroy），并在每帧
      // 推送前复核身份仍有效——否则 rotate 之后新签的 `riffAccessUrl`（Riff 沙箱
      // 写凭据）会顺着这条老连接送给上一任持有者。匿名 public-read 连接没有认证
      // 会话，行为不变。
      // P1-14 姊妹项：这条流的能力口径必须与 REST 同源。Workbench-only 身份对
      // `GET /api/schedules` 是明确的 401，`/events` 就不能把同一份排程（含
      // prompt / workingDir / fired 的 error 原文）换个管子送出去——过滤在
      // createDashboardEventsStream 内部按 audience 执行，见 events-sse.ts。
      const eventsAudience: DashboardEventAudience = authed
        ? 'management'
        : workbenchOnlyIdentity ? 'workbench' : 'anonymous';
      const stream = createDashboardEventsStream({
        res,
        authSessionId: apiTokenGate.kind === 'allow'
          ? apiTokenGate.authSessionId
          : (requestIdentity?.authSessionId ?? null),
        audience: eventsAudience,
        isAuthSessionLive: terminalAuthSessionLive,
        bind: (authSessionId, close) => authSessionConnections.register(authSessionId, close),
      });
      const off = aggregator.on(ev => {
        // Session rows follow the same three-way audience as GET /api/sessions,
        // or a Workbench viewer would receive the preview descriptor on the
        // initial REST fetch and then lose it on the first live patch.
        const projectedBody = projectSessionPreviewEventForBrowser(ev.type, ev.body) as typeof ev.body;
        let body = projectSessionEventForAudience(
          ev.type,
          projectedBody,
          sessionBoardAudience,
        ) as typeof ev.body;
        // Authenticated management browsers may edit the flat source value,
        // but daemon-side references/hashes/nested records must never leave the
        // dashboard. Patch nulls are retained so merge-based clients clear the
        // prior source after inline↔file replacement or removal.
        if (ev.type === 'schedule.created' || ev.type === 'schedule.updated') {
          const b = body as { schedule?: Record<string, unknown>; patch?: Record<string, unknown>; id?: string };
          body = {
            ...b,
            ...(b.schedule ? { schedule: stripSchedulePreconditionMaterial(b.schedule) } : {}),
            ...(b.patch ? {
              patch: stripSchedulePreconditionMaterial(b.patch, { preserveClearMarkers: true }),
            } : {}),
          } as typeof ev.body;
        }
        // Schedules stay on the MANAGEMENT gate, mirroring the GET
        // /api/schedules carve-out: schedule events carry the full task object
        // (prompt = business instructions, workingDir = repo/customer path) and
        // `/api/schedules` is not a Workbench capability, so widening this to
        // `sessionBoardAudience` would let an H5 identity read over `/events`
        // what the REST route refuses it.
        // Workbench-only identities never reach this redaction at all — the
        // stream drops every `schedule.*` frame for them (P1-14 sibling); this
        // branch is the ANONYMOUS publicReadOnly path, which the REST route
        // does serve, redacted the same way.
        if (!authed && (ev.type === 'schedule.created' || ev.type === 'schedule.updated')) {
          const b = body as { schedule?: Record<string, unknown>; patch?: Record<string, unknown>; id?: string };
          body = {
            ...b,
            ...(b.schedule ? { schedule: redactSchedulesForPublic([b.schedule])[0] } : {}),
            ...(b.patch ? { patch: redactSchedulesForPublic([b.patch])[0] } : {}),
          } as typeof ev.body;
        }
        stream.write(ev.type, { larkAppId: ev.larkAppId, body });
      });
      let lastTitleMode = currentTitleMode();
      const refreshTitleMode = () => {
        const mode = currentTitleMode();
        if (mode === lastTitleMode) return;
        lastTitleMode = mode;
        stream.write('dashboard.sessionTitleMode', { body: { mode } });
      };
      if (eventsAudience !== 'anonymous') titleModeListeners.add(refreshTitleMode);
      // `source: 'dashboard'` 标出这是本流自己的 15s 心跳：各 daemon 的心跳也经上面的
      // aggregator 转发过来，前端判断「链路是否逐帧实时」只能拿单一来源的节奏来比。
      const hb = setInterval(() => {
        stream.write('heartbeat', { ts: Date.now(), source: 'dashboard' });
        // Pick up changes made outside this dashboard process as well.
        if (eventsAudience !== 'anonymous') refreshTitleMode();
      }, 15_000);
      // Push a bots.changed frame whenever the online bot roster actually
      // changes (bot added / removed / renamed / re-indexed) so the Bot 配置
      // page can auto-refresh without a manual reload. registry.on fires on
      // every 15s poll and 30s heartbeat rewrite, so gate on a roster signature
      // that ignores lastHeartbeat — otherwise we'd spam a frame every poll.
      // 连上先推一份名册对账摘要（含 daemon 进程代次）：断线 / 后台挂起期间名册若变了，
      // 或有 bot 重启过（配置可能随之变了），前端据此补发一次 bots.changed；没变就不
      // 打扰——Bot 配置页重拉会卸掉编辑器、丢掉未保存的草稿。连接期间的帧见
      // trackRosterFrames。
      const roster = trackRosterFrames(registry.list());
      stream.write(roster.connect.event, { body: roster.connect.body });
      const offRoster = registry.on(online => {
        const frame = roster.next(online);
        if (frame) stream.write(frame.event, { body: frame.body });
      });
      // WeCom sessions never travel on this stream. A host admin's stream (the
      // test /api/sessions merges WeCom rows under) hears only that they changed,
      // in a frame without data, and reads them from /api/wecom/sessions; every
      // other stream subscribes to nothing.
      const offWecomSessions = wecom.watchSessions(
        legacyAuthed && requestIdentity?.kind === 'legacy-dashboard',
        event => { stream.write(event, {}); },
      );
      res.on('close', () => {
        titleModeListeners.delete(refreshTitleMode);
        off(); offRoster(); offWecomSessions(); clearInterval(hb); stream.dispose();
      });
      return;
    }

    // Public API + static frontend land in Task 17 / 18. For now: 404.
    jsonRes(res, 404, { error: 'not_found_yet', path: url.pathname });
  } catch (err) {
    logger.error('[dashboard] handler error', err);
    if (!res.headersSent) jsonRes(res, 500, { error: String(err) });
  }
});

// OAuth loopback callback for browsers running on the same machine as BotMux.
// Remote-browser deployments cannot reach this loopback listener; their
// Dashboard keeps the manual callback-URL paste flow as a fallback.
const oauthCallbackServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1:9768');
  if (req.method !== 'GET' || url.pathname !== '/callback') {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  // A callback whose login this process never started belongs to another
  // BotMux (the issuing daemon). Do not consume it here; tell the person where
  // to send it.
  const page = await answerOAuthLoopbackCallback(url.toString(), {
    origin: callbackOrigin,
    // This listener can receive a daemon-issued hosted /login in a fresh
    // Dashboard process; use the same reconciling consumer as manual callbacks.
    consume: callbackUrl => consumeDashboardOAuthCallback({
      callbackUrl, loadConfigs: loadBotConfigs, consume: handleCallbackUrlDetailed,
    }),
    onError: error => logger.warn(`[dashboard] OAuth loopback callback failed: ${(error as Error).message}`),
  });
  res.writeHead(page.status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  return res.end(page.html);
});

oauthCallbackServer.on('error', error => {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EADDRINUSE') {
    logger.warn('[dashboard] OAuth loopback port 127.0.0.1:9768 is already in use; remote/manual callback fallback remains available');
  } else {
    logger.warn(`[dashboard] OAuth loopback server error: ${(error as Error).message}`);
  }
});
oauthCallbackServer.listen(9768, '127.0.0.1', () => {
  logger.info('[dashboard] OAuth loopback callback listening on 127.0.0.1:9768');
});

// Web terminal WebSocket reverse-proxy: bridge `/s/*` upgrade requests through to
// the local terminal proxy (which in turn bridges to the session worker). Raw
// socket-to-socket bridge: dial 127.0.0.1:<terminalProxyPort>, replay the upgrade
// request line + headers verbatim, then pipe both directions. Mirrors how
// terminal-proxy.ts bridges to the worker. Non-`/s/*` upgrades are dropped (the
// dashboard SPA uses SSE, not WebSocket).
server.on('upgrade', async (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
  try {
    const rawUrl = req.url ?? '/';
    if (durableDashboardSessionSync) {
      await durableDashboardSessionSync.hydrateRequest(req);
      const parsedUpgradeUrl = new URL(rawUrl, `http://${req.headers.host ?? 'localhost'}`);
      const parsedTerm = parseTerminalFrontPath(parsedUpgradeUrl.pathname);
      const viewToken = parsedTerm ? parsedUpgradeUrl.searchParams.get('viewToken') : null;
      if (parsedTerm && viewToken) {
        const boundAuthSession = terminalViewCapabilityAuthSession(SECRET, parsedTerm.sessionId, viewToken);
        if (boundAuthSession) {
          await durableDashboardSessionSync.syncAuthSession(boundAuthSession);
        }
      }
    }
    // Preview 的 WS 必须第一个判：沙箱化之后它来自不透明来源（`Origin: null`），
    // 凭据是路径里的 content capability，绝不能被下面的管理类 Origin 校验误杀。
    if (sessionPreviewProxy.handleUpgrade(req, clientSocket, head)) return;
    // P1-11：管理类 WS（会话终端 / 宿主终端）升级不经 HTTP 门禁，浏览器对 WS 握手
    // 一定带 Origin，所以「带了但对不上（含 null）」一律拒——同站兄弟子域和
    // localhost 其它端口正是 SameSite=Lax 挡不住的那一类。
    //
    // 判之前**先按 path 分流**可信来源档位：会话终端 `/s/*` 认平台 `m-`+`t-`（分享
    // 出去的终端页就住在 `t-`），而 `/host-terminal/*` 的另一头是宿主 shell，只认
    // management 档。合在一起判的话，`t-` 就连带成了裸 bash 那条 WS 的可信 Origin。
    const upgradeRoute = classifyManagementUpgrade(rawUrl);
    const upgradeOrigin = managementUpgradeOrigin(req.headers, upgradeRoute.surface);
    if (!upgradeOrigin.ok) {
      const body = JSON.stringify({ ok: false, error: upgradeOrigin.error });
      clientSocket.end([
        'HTTP/1.1 403 Forbidden',
        'content-type: application/json; charset=utf-8',
        'cache-control: no-store',
        'connection: close',
        `content-length: ${Buffer.byteLength(body)}`,
        '',
        body,
      ].join('\r\n'));
      return;
    }
    // 宿主终端 WS（owner-only）：manager 内部再自校验管理 cookie + legacy 管理身份。
    if (upgradeRoute.route === 'host-terminal') {
      if (hostTerminalManager.handleUpgrade(req, clientSocket, head)) return;
    }
    if (await wecom.terminalUpgrade(req, clientSocket, head)) return;
    if (terminalFrontProxy.handleUpgrade(req, clientSocket, head)) return;
    clientSocket.destroy();
  } catch {
    try { clientSocket.destroy(); } catch { /* ignore */ }
  }
});

// 拉长 keep-alive 空闲超时：中心化平台反代用 keep-alive 连接池复用隧道连接，但 Node 默认
// keepAliveTimeout 才 5s——空闲>5s 后 dashboard 把连接关了，而平台侧 Agent 可能还把它留在池里
// 复用 → 撞到刚关的连接、首批请求 502。把它拉到 75s（headersTimeout 需更大），让池里的连接在
// 正常使用间隔内不被这端提前关掉，平台复用稳、不再有 stale-reuse 的首批 502。本地直连无副作用。
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;

// Probe upward on EADDRINUSE rather than crashing with an unhandled 'error':
// a second botmux instance on this host (or a stray process) holding the
// configured port would otherwise tear the dashboard process down on bind.
// The bound port is persisted so `botmux dashboard` can still reach us.
//
// Everything that makes this machine reachable from the platform hangs off the
// resolution below (startPlatformTunnelIfBound). A bind that neither resolves
// nor rejects is therefore "machine offline" with an empty log — so keep a
// heartbeat on it: if we are still not listening after a while, say so, and say
// what to look at. listenWithProbe itself is bounded and will reject rather
// than hang; this is the belt to that suspenders.
const LISTEN_PENDING_WARN_MS = 30_000;
const listenStartedAt = Date.now();
const listenPendingWarn = setInterval(() => {
  const waitedS = Math.round((Date.now() - listenStartedAt) / 1000);
  logger.warn(
    `[dashboard] still not listening on ${config.dashboard.host}:${config.dashboard.port} after ${waitedS}s`
    + ' — platform tunnel not started yet. Likely a starved event loop (check this process\'s CPU)'
    + ' or a loopback occupant on the port; a bounded release failure will surface as an error below.',
  );
  if (waitedS >= 60) {
    logger.error(`[dashboard] still not listening after ${waitedS}s — exiting so the supervisor restarts the dashboard.`);
    process.exit(1);
  }
}, LISTEN_PENDING_WARN_MS);
listenPendingWarn.unref();
listenWithProbe({
  server,
  port: config.dashboard.port,
  host: config.dashboard.host,
  portAvailable: dashboardPortAvailable,
  verifyBound: verifyDashboardBinding,
  log: (m) => logger.warn(`[dashboard] ${m}`),
}).then((port) => {
  clearInterval(listenPendingWarn);
  boundDashboardPort = port;
  try { atomicWriteFileSync(PORT_PATH, String(port)); } catch (e) {
    logger.warn(`[dashboard] Failed to persist port to ${PORT_PATH}: ${(e as Error).message}`);
  }
  // Card builders (daemons / CLIs never see the H5 config) read this to pick
  // the「工作流 ›」link: the Feishu sidebar only when H5 login can work there.
  try { publishDashboardH5Presence(dashboardH5LoginUsable(dashboardH5AuthConfig)); } catch (e) {
    logger.warn(`[dashboard] Failed to record H5 login availability: ${(e as Error).message}`);
  }
  logger.info(`[dashboard] listening on ${config.dashboard.host}:${port}`);
  // #2062 F5: the advertised route port defaults to BOTMUX_DASHBOARD_PORT, but
  // the listener may have probed past a busy port. An explicit
  // BOTMUX_TERMINAL_ROUTE_PORT (e.g. a NodePort mapping) is trusted as-is.
  if (terminalRouteRegistry && !process.env.BOTMUX_TERMINAL_ROUTE_PORT?.trim()
      && terminalRoutePort !== undefined && terminalRoutePort !== port) {
    logger.warn(`[terminal-route] advertised port ${terminalRoutePort} differs from the listening port ${port}; `
      + 'peer replicas will fail to reach terminals here — set BOTMUX_TERMINAL_ROUTE_PORT explicitly');
  }
  // Resolve durable local-copy transactions first. Their `.copy-backup-*`
  // trees are not ordinary trash and must never be swept before recovery.
  try { recoverLocalSkillCopyTransactions(); } catch (err) {
    logger.error(`[skills] Local-copy transaction recovery failed; it will retry before the next registry write: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Reclaim only ordinary `.trash-*` skill trees left by completed transactions
  // or interrupted background unlink. Best-effort and fire-and-forget.
  sweepStoreTrash();
  startPlatformTunnelIfBound();
  // Scheduled auto-cleanup of idle sessions (config-gated, default OFF). Runs in
  // the dashboard process — the only one holding the cross-bot session view and
  // the per-bot close fan-out, and a single host-wide process (so no N-way
  // duplication). It shares the manual /cleanup-idle response handling and adds
  // the same bounded close deadline used by the single-session action route.
  startAutoCleanup({
    getSessions: () => aggregator.getSessions(),
    closeCandidate: async (s) => {
      try {
        const upstream = await proxyToDaemon(
          s.larkAppId ?? '',
          `/api/sessions/${encodeURIComponent(s.sessionId)}/close`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idleCleanup: true, idleCleanupSource: 'scheduled' }), signal: AbortSignal.timeout(dashboardSessionActionTimeoutMs('close')) },
        );
        const text = await upstream.text();
        let parsed: any = null;
        try { parsed = JSON.parse(text); } catch { /* tolerate */ }
        const ok = upstream.ok && parsed?.ok === true;
        const residual = ok ? parseCloseResidual(parsed) : undefined;
        return {
          sessionId: s.sessionId,
          ok,
          archiveError: parsed?.archiveError,
          ...(residual ? { residual } : {}),
          error: ok ? undefined : (parsed?.error ?? `http_${upstream.status}`),
        };
      } catch (e: any) {
        return { sessionId: s.sessionId, ok: false, error: e?.message ?? String(e) };
      }
    },
    log: (m) => logger.info(`[auto-cleanup] ${m}`),
  });
}).catch((err) => {
  clearInterval(listenPendingWarn);
  if ((err as NodeJS.ErrnoException).code === LISTEN_RELEASE_WEDGED_CODE) {
    // The http server got stuck between close() and re-listen; nothing in this
    // process can recover that. Exit so the fleet supervisor respawns a fresh
    // one — a visible restart beats an invisible dashboard with no tunnel.
    logger.error(`[dashboard] ${(err as Error).message} — exiting so the supervisor restarts the dashboard.`);
  } else {
    logger.error(`[dashboard] could not bind near ${config.dashboard.host}:${config.dashboard.port} after probing — set BOTMUX_DASHBOARD_PORT to a free port. ${(err as Error).message}`);
  }
  process.exit(1);
});

// Federation: periodically push this deployment's bots + heartbeat to every hub
// it has joined (best-effort; no-op when not federated). Keeps remote rosters fresh.
const federationSync = setInterval(() => {
  // sessionsProvider：顺带把本部署在各团队协作群里的会话裁剪行上报给团队 host
  // （hub 在 sync 响应里下发协作群清单，详见 syncAllMemberships）。
  // aggregator Row 是宽松索引类型，实际为 SessionRow（含 chatId 等字段）
  syncAllMemberships(config.session.dataDir, fetch, liveBots(), () => {
    // Session rows carry a botName snapshot; the hub's team board shows the
    // current name, re-resolved by appId like /api/sessions.
    const nameOf = dashboardBotNameLookup();
    return aggregator.getSessions().map(s => {
      const n = s.larkAppId ? nameOf(s.larkAppId) : undefined;
      return n && n !== s.botName ? { ...s, botName: n } : s;
    }) as unknown as TeamSessionRowLike[];
  })
    .catch(() => { /* best-effort */ });
}, 2 * 60 * 1000);
federationSync.unref();

// 单候选自动绑定：standalone（未入团队）部署不必手动点面板「绑定」——用各机器人自己的
// 凭证从 allowedUsers 解析出唯一负责人就自动认领，左上角飞书头像 / 拉群把发起人拉进群 /
// 机器人归属随即生效。多候选（部署里配了多个人）仍保留手动选择。幂等：绑定后即刻 no-op。
// 启动时按 0/5/15/60s 退避重试几次以覆盖 boot 时网络/凭证尚未就绪，之后交给手动按钮，
// 不挂进永久心跳（避免对真·多候选/无 allowedUsers 的部署每 2 分钟空打飞书）。
async function tryAutoBindOwner(): Promise<'done' | 'retry'> {
  try {
    const r = await autoBindOwnerIfUnambiguous(config.session.dataDir, { fetcher: fetch, live: liveBots() });
    if (r.status === 'bound') { logger.info(`[identity] 已自动绑定本部署负责人：${r.owner?.name || r.owner?.unionId}（头像/拉群/归属即时生效）`); return 'done'; }
    if (r.status === 'already_bound') return 'done';
    if (r.status === 'need_choice') { logger.info(`[identity] 检测到 ${r.candidates?.length ?? 0} 个候选负责人，请到面板「团队」手动选择绑定`); return 'done'; }
    return 'retry'; // no_candidates：可能是网络/凭证未就绪的瞬时失败，退避后重试
  } catch (e) {
    logger.debug(`[identity] 自动绑定尝试失败（将退避重试）：${(e as Error).message}`);
    return 'retry';
  }
}
void (async () => {
  for (const delayMs of [0, 5_000, 15_000, 60_000]) {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if ((await tryAutoBindOwner()) === 'done') return;
  }
})();

// 中心化平台隧道：按规范化 platformUrl 并行维护，主平台只影响默认链接与全局默认值。
// 投递失败必须可见：daemon 不再用合成 ready 兜底，快照管道若持续不通（混部/配置漂移），
// 只靠 30s 重放会让托管 bot 静默停在 connecting；按 app+原因节流告警，不记录 URL/报文。
const hostedTunnelStateWarnAt = new Map<string, number>();
const warnHostedTunnelStateDelivery = (appId: string, ipcPort: number, reason: string): void => {
  const key = `${appId}:${reason}`;
  const now = Date.now();
  if (now - (hostedTunnelStateWarnAt.get(key) ?? 0) < 60_000) return;
  hostedTunnelStateWarnAt.set(key, now);
  logger.warn(`[hosted-tunnel-state] 健康快照投递失败 app=${appId} port=${ipcPort} reason=${reason}；将随对账重放重试`);
};
const hostedTunnelStateReporter = new HostedTunnelStateReporter({
  targets: snapshot => hostedTunnelStateTargets(snapshot, loadBotConfigs(), registry.list()),
  post: async (daemon, snapshot) => {
    try {
      const response = await fetchDaemonIpc(daemon.ipcPort, HOSTED_LARK_TUNNEL_STATE_IPC_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(snapshot),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) warnHostedTunnelStateDelivery(daemon.larkAppId, daemon.ipcPort, `http_${response.status}`);
    } catch {
      warnHostedTunnelStateDelivery(daemon.larkAppId, daemon.ipcPort, 'network');
    }
  },
});
const requestPlatformOAuthRedirectRepair = createPlatformOAuthRedirectRepairTrigger({
  log: message => logger.warn(`[platform-tunnel] ${message}`),
});
const platformTunnels = new PlatformTunnelSupervisor({
  readBindings: readPlatformBindings,
  removeBinding: (platformUrl, expected) => removePlatformBinding(platformUrl, expected),
  pendingStore: {
    load: readPendingPlatformRemovals,
    add: addPendingPlatformRemoval,
    addAll: addPendingPlatformRemovals,
    remove: removePendingPlatformRemoval,
  },
  onBindingRemoved: revokeRemovedPlatformBinding,
  isPrimary: binding => readPlatformBinding()?.platformUrl === binding.platformUrl,
  signature: binding => JSON.stringify({
    machineId: binding.machineId,
    machineToken: binding.machineToken,
    bindingGeneration: binding.bindingGeneration ?? 0,
    name: binding.name,
    primary: readPlatformBinding()?.platformUrl === binding.platformUrl,
  }),
  startTunnel: (binding, hooks) => {
    const existingToken = currentDashboardToken();
    // Avoid re-validating an already-materialized token path on managed hosts.
    if (!existingToken) {
      loadOrCreatePersistedToken(TOKEN_PATH);
      logger.info('[platform-tunnel] 已初始化 dashboard token');
    }
    const version = readBotmuxVersion();
    const primary = readPlatformBinding()?.platformUrl === binding.platformUrl;
    const teamSyncOwner = { platformUrl: binding.platformUrl, machineId: binding.machineId };
    if (primary) {
      const durableOwner = getPlatformTeamSyncOwner(config.session.dataDir);
      if (durableOwner?.platformUrl !== teamSyncOwner.platformUrl || durableOwner?.machineId !== teamSyncOwner.machineId) {
        clearPlatformTeamSync(config.session.dataDir, teamSyncOwner);
      }
    }
    let secondaryTeamSyncRev = '';
    const handle = startPlatformTunnelClient({
      binding,
      representedBindings: hooks.representedBindings,
      onRepresentedBindingsChanged: hooks.onRepresentedBindingsChanged,
      onOAuthRedirectRepairRequired: requestPlatformOAuthRedirectRepair,
      getDashboardPort: () => boundDashboardPort,
      getDashboardToken: currentDashboardToken,
      getVersion: () => version,
      getBots: () => readPlatformBotsInfo(config.session.dataDir),
      getTeamSyncRev: () => primary ? getPlatformTeamSyncRev(config.session.dataDir, teamSyncOwner) : secondaryTeamSyncRev,
      onTeamSync: payload => {
        // The legacy team-trust snapshot is primary-owned. Secondary tunnels ack
        // their own rev without overwriting that global authorization state.
        if (primary) handlePlatformTeamSync(binding, payload);
        else secondaryTeamSyncRev = payload.rev;
      },
      onUnbound: hooks.onUnbound,
      onConnectionStateChange: snapshot => hostedTunnelStateReporter.update(snapshot),
      applyClientDefaults: primary,
      log: (msg, extra) => logger.info(`[platform-tunnel] ${binding.platformUrl} ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`),
    });
    logger.info(`[platform-tunnel] 绑定到 ${binding.platformUrl}，启动隧道`);
    return handle;
  },
  log: (message, error) => logger.warn(`[platform-tunnel] ${message}: ${error instanceof Error ? error.message : String(error ?? '')}`),
});
onPlatformBindingAuthScopeChange(({ previous, next }) => {
  if (platformBindingAuthScopeOrigin(previous) !== platformBindingAuthScopeOrigin(next)) {
    revokeRemovedPlatformBinding(previous);
  }
});
onPlatformClientDefaultsChange(() => {
  void broadcastOpenApiTransportReload();
});
function readBotmuxVersion(): string {
  // 与本地 dashboard「版本与更新」卡同源：源码 checkout 的 package.json 是占位的 0.0.0，
  // resolveCurrentVersion() 会用 git describe 推出真实版本（如 2.91.1），npm 安装则用 package.json。
  try {
    return resolveCurrentVersion();
  } catch {
    return 'unknown';
  }
}
function startPlatformTunnelIfBound(): void {
  try {
    platformTunnels.reconcile();
  } catch (e) {
    logger.warn(`[platform-tunnel] 对账失败: ${(e as Error).message}`);
  } finally {
    // Replaying latest snapshots covers daemon startup and a lost IPC transition;
    // HostedConnection de-duplicates identical revisions, so healthy bots stay idle.
    hostedTunnelStateReporter.replay();
  }
}

// CLI notification is the fast path; this bounded cadence is the eventual
// consistency path for unreachable/failed notifications and pending unbound writes.
const platformTunnelReconcileTimer = setInterval(startPlatformTunnelIfBound, 30_000);
platformTunnelReconcileTimer.unref();

/** 平台 team-sync 落盘（roster + 团队群镜像）。 */
function handlePlatformTeamSync(binding: PlatformBinding, payload: PlatformTeamSyncMessage): void {
  const applied = applyPlatformTeamSync(config.session.dataDir, payload, Date.now(), {
    platformUrl: binding.platformUrl,
    machineId: binding.machineId,
  });
  if (!applied) {
    logger.warn('[platform-tunnel] team-sync 负载无效，忽略');
    return;
  }
  logger.info(`[platform-tunnel] team-sync 已应用 rev=${applied.rev} teams=${applied.teams.length}`);
}

// Graceful shutdown
async function shutdown(): Promise<void> {
  dashboardShuttingDown = true;
  replicaReadinessProbe.invalidate();
  triggerPeerRouter?.invalidate();
  durableDashboardSessionSync?.stop();
  durableApiTokenStore?.stop();
  await auxiliaryGcRuntime?.stop();
  await sessionRetentionRuntime?.stop();
  await queueRetentionRuntime?.stop();
  codexNotifierAbort.abort();
  stopAutoCleanup();
  for (const sub of subs.values()) sub.off();
  subs.clear();
  registry.stop();
  resourceMonitor.stop();
  clearInterval(platformTunnelReconcileTimer);
  platformTunnels.stopAll();
  hostTerminalManager.shutdown();
  await Promise.all([
    hostReplicaHeartbeat?.stop(1_500),
    peerEndpointHeartbeat?.stop(1_500),
  ]);
  await closeFeedbackStorage(config.session.dataDir);
  setDurableConfigCoordinator(undefined);
  if (oauthCallbackServer.listening) oauthCallbackServer.close();
  server.close(() => {
    void dashboardCoordinationRuntime?.close()
      .catch(error => logger.warn(`[durable-config] provider close failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => process.exit(gracefulProcessExitCode()));
    if (!dashboardCoordinationRuntime) process.exit(gracefulProcessExitCode());
  });
  // Hard-exit fallback after 5s
  setTimeout(() => process.exit(gracefulProcessExitCode()), 5_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('exit', () => dashboardCoordinationRuntime?.terminate());
