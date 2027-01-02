import { hasDutyPublishPermission, isDutyTurn } from '../../src/utils/duty-turn.js';
import { matchesSteerScope, codexAppRootCanReceiveSteer, codexAppSteerFields } from '../../src/utils/codex-app-steerable.js';
import { normalizeBackendType } from '../../src/core/backend-type.js';
import { createSubmitFailureChainController } from '../../src/services/submit-failure-chain.js';
import { resolveStructuredBridgeReplyRuntime } from '../../src/services/codex-bridge-queue.js';
import { readLatestPiRuntime, piRuntimeModelForAttach } from '../../src/services/pi-transcript.js';
import { claudeWritableTreeRoot } from '../../src/services/transcript-resolver.js';
import { scratchViewPath } from '../../src/services/scratch-host-view.js';
import { CodexRunnerFreshnessInputQueue } from '../../src/services/codex-runner-freshness.js';
import { readClaudeCapacityObservationPrefix, readClaudeCapacityObservationAppend, selectClaudeCapacityObservationReplay } from '../../src/services/claude-capacity-observation.js';
import { ActiveTurnAuthority, hasQueuedOtherSenderAhead, waitsBehindOtherSender } from '../../src/core/active-turn-authority.js';
import { assertExecutionCapacityObservationInit, assertExecutionCapacityObservationIdentity, assertExecutionCapacityObservationMutationAllowed } from '../../src/core/execution-capacity-observation-gate.js';
import { PiSubmitReadyGate, isPiSubmitReadyEvent, shouldArmPiSubmitReadyGate } from '../../src/adapters/cli/pi-submit-ready.js';
import { PurgeContinuationLease } from '../../src/services/image-purge-recovery.js';
import { DoubaoTurnTools } from '../../src/services/doubao-transcript.js';
import { claudeAdvisorRejectedModel, isExplicitClaudeAdvisorRejection } from '../../src/services/claude-advisor-session.js';
import { parseTestMsEnv } from '../../src/utils/timing.js';
import { stripAnsiScreenText } from '../../src/utils/idle-detector.js';
import { captureTraexPromptCheckpoint, inspectTraexFailedPrompt, withTraexFailedPrompt } from '../../src/services/traex-prompt-checkpoint.js';
import { traeSessionsRoot } from '../../src/services/traex-paths.js';
import { resolveSandboxInstallLayout, filterSelfBinaryExecEntries, selectCliExecutableCarveBin } from '../../src/adapters/cli/install-root-masks.js';
/**
 * Execute ONE real function or named callback of src/worker.ts against an injected
 * module scope, without importing the worker (its module body installs process
 * IPC/signal handlers and starts runtime services).
 *
 * Same technique as test/worker-codex-session-upgrade.test.ts: locate the
 * function declaration in the TypeScript AST, transpile just that declaration,
 * and evaluate it inside `with (scope)`. The scope is a Proxy that claims every
 * identifier, so reads of worker globals come from the caller's object and —
 * unlike a bare `with` — writes to worker globals land back in that object
 * instead of leaking onto globalThis. Names the caller did not provide fall
 * back to globalThis (JSON, Promise, Error, …).
 *
 * The assertions a caller writes are therefore about what the production code
 * DOES. The coupling to source text is limited to the function's name and the
 * worker globals it reads; renaming either fails loudly (missing function /
 * undefined read), never silently green.
 */
import { awaySummaryFocusRefusal } from '../../src/services/away-summary-focus.js';
import { paneReplyDeliveryFromProcessTree } from '../../src/services/pane-reply-delivery.js';
import { codexAppResumeAppliesPinnedEffort } from '../../src/services/codex-reasoning-effort.js';
import { createUsageLimitTracker } from '../../src/utils/usage-limit-tracker.js';
import { REPLY_DELIVERY_ENV } from '../../src/services/send-completion-hint.js';
import { antigravityPtyBoardTurnBlocksTypeAhead, automaticScheduledInputTask, coalesceAutomaticScheduledInputs, isHeldBotInput, isQueuedScheduleRun, visibleTurnInputAllowsTypeAhead, waitsForVisibleTurnOnly, promoteInteractiveInputPastQuotaSchedules, queuedInputContainsMergedSources, scheduledRecoveryInputTask } from '../../src/utils/pending-input-queue.js';
import { parseScheduledTurnId } from '../../src/core/scheduled-turn-provenance.js';
import { isCriticalInterruptKey } from '../../src/adapters/backend/critical-control-key.js';
import { revalidateRestoredTaskContinuation } from '../../src/core/task-continuation-caller.js';
import { isUnsentInputReplayable, removeTakenUnsentInputs } from '../../src/services/unsent-input-journal.js';
import {
  classifyRawSessionRotationCommand,
  resolveRotationSupersededMeta,
} from '../../src/services/rotation-command-origin.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { watch as fsWatch } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type ts from 'typescript';
import { compiledSlice, typescript } from './source-slices.js';
import {
  cliUsageLimitEpisodeKey,
  isAntigravityNativeLimit,
  isTransientRateLimit,
  reconcileUsageLimitState,
  screenshotUsageLimitDedupSuffix,
  usageLimitEvidenceKey,
} from '../../src/utils/cli-usage-limit.js';
import { isAntigravityIdleComposerScreen, supportsAntigravityReadyFooterQuota } from '../../src/adapters/cli/antigravity.js';
import { larkTransportEnabled } from '../../src/core/types.js';
import { larkToolIdentityEnabled } from '../../src/core/lark-tool-binding.js';
import { CompactCodexProgress, cotToolExitCode, cotToolResultFailed } from '../../src/services/codex-app-progress.js';
import { isCodexFamilyCliId } from '../../src/adapters/cli/types.js';
import { isClaudeFamilyCliId } from '../../src/adapters/cli/types.js';
import { isCodexAppCliId } from '../../src/adapters/cli/types.js';
import { boundedPublicCommentary } from '../../src/services/codex-app-cot.js';
import { substituteReadOnlyMcpTools, substituteReadOnlySupportReason } from '../../src/core/substitute-mode-policy.js';
import { readPluginRegistry } from '../../src/services/plugin-registry-store.js';
import { applyCursorOpeningPromptMarker, createCursorOpeningPromptMarker, cursorOpeningBridgeMarkInput, prepareCursorManagedWrite } from '../../src/adapters/cli/cursor.js';
import { findAttestedAntigravityConversationId, inspectAntigravityConversationIdByPid } from '../../src/services/antigravity-discovery.js';
import {
  antigravityScheduledFrontierFromState,
  antigravityStateFromScheduledFrontier,
  reapplyAntigravityScheduledFireRouting,
} from '../../src/services/antigravity-scheduled-recovery.js';
import { classifyLiveToolActivity, classifyToolActivity, foldToolProgressUpdates, supportsTaskSummary, thoughtActivityHeading, toolActivityDetail, toolDisplayDetail, toolResultHint } from '../../src/services/task-progress-activity.js';
import { advanceAncestorSessionTurn, parseAbsorbedHostBinding, parseSettledAbsorbedTurns } from '../../src/core/session-marker.js';
import { readAttestedProcessStartIdentity, readProcessStartIdentity } from '../../src/utils/process-identity.js';
import { GOAL_ENV } from '../../src/workflows/v3/contract.js';
import { AntigravityNativeQuotaLog, currentAntigravityNativeQuota } from '../../src/services/antigravity-native-quota.js';
import { createAntigravityQuotaStateMachine } from '../../src/services/antigravity-quota-state.js';
import { antigravityCursorFromState } from '../../src/services/bridge-turn-journal.js';
import {
  antigravityPendingCommandCount,
  antigravityTurnAnsweredInTranscript,
  antigravityTurnFailedWithoutOutput,
  clearAntigravityTranscriptTurnState,
  clearOrphanedAntigravityPendingTasks,
  confirmAntigravityOrphanRelease,
  evaluateAntigravityOrphanReleaseEvidence,
  pendingMarkerComponents,
  pendingMarkerIdentity,
  pendingMarkersCovered,
  drainAntigravityTranscript,
  extractBotmuxMessageLocationTurnId,
  findCompletedAntigravityTurnIdsPaired,
  foldOutstandingCommands,
  isAntigravityConversationFullyIdleInSummaryDb,
} from '../../src/services/antigravity-transcript.js';
import { shouldAcceptAntigravityDiscoveredSessionId } from '../../src/services/antigravity-bridge-decision.js';
import {
  antigravityDeferredPreservedFinalSuppressed,
  antigravityFoldedSuccessorFinalCoversCandidate,
  antigravityPreviewSuppressedByFinalSend,
  buildAntigravityDeferredPreservedBatch,
  resolveAntigravityFoldedSuccessorFinalDelivery,
  shouldDeferAntigravityPreservedFinal,
  shouldEmitAntigravityBackgroundReply,
  shouldSuppressAntigravityOneShotScheduleFallback,
} from '../../src/services/antigravity-background-reply.js';
import { minimaxCompactQueueSuppressesPromptReady } from '../../src/core/inject-queue-policy.js';
import { inputForcesSerialTurn, resolveInitEffectivePrompt } from '../../src/utils/pending-input-queue.js';
import { clearStatuslineSnapshot } from '../../src/services/statusline-snapshot.js';
import { contractTerminalStatus, executionObserverSupported } from '../../src/services/session-contract.js';
import * as runtimeReservation from '../../src/services/runtime-reservation.js';
import { isRemoteBackendType } from '../../src/core/persistent-backend.js';
import { cliKeepsExactResumeAcrossRestarts, locateOnPath } from '../../src/adapters/cli/registry.js';
import { buildReproduceCommand, selectReproduceLaunch, shouldCaptureSpawnReproduceCommand } from '../../src/adapters/backend/reproduce-command.js';
import { TmuxPipeBackend } from '../../src/adapters/backend/tmux-pipe-backend.js';
import { migrateLegacySandboxFields } from '../../src/adapters/cli/fs-policy.js';
import { syncWorkerSendCredForSpawn as realSyncWorkerSendCredForSpawn, isolationPanePolicyDigestSet } from '../../src/adapters/cli/read-isolation.js';
import { envSandboxMode } from '../../src/adapters/cli/sandbox-mode.js';
import { fileSandboxOnlyMode } from '../../src/adapters/cli/file-sandbox-mode.js';
import { withoutReplySecrets } from '../../src/core/guest-guard/secret-redaction.js';
import { validateCodexConfigHome } from '../../src/services/codex-config-home.js';
import { setWorkerSessionTempRoot } from '../../src/core/session-temp.js';
import { syncClientAssertionApp } from '../../src/im/lark/lark-auth.js';
import { traexQuestionFlowVisible } from '../../src/utils/traex-question-page.js';
import { TraexTurnCompletionTracker } from '../../src/services/traex-turn-completion.js';
import {
  STALE_PROGRAM_STATUS_QUIET_MS,
  TRAEX_STALE_RECOVERY_MAX_MS,
  traexStaleRecoveryWithinQuietWindow,
} from '../../src/utils/stale-program-status.js';
import { antigravityBlockingPageTail } from '../../src/utils/antigravity-blocking-page.js';
import { isNativeReasoningEffort, isNativeReasoningEffortForCli } from '../../src/services/native-reasoning-observation.js';
import { readNativeReasoningFooter } from '../../src/utils/native-reasoning-footer.js';
import { readGrokRuntimeObservation } from '../../src/services/grok-runtime-observer.js';
import { ClaudeEffortObserver } from '../../src/services/claude-effort-observer.js';
import { TerminalEffortChoiceTracker } from '../../src/services/terminal-effort-choice.js';
import { shouldSkipScratchResumeProbe } from '../../src/services/atomcode-sessions.js';
import { diagnoseBackendSubmitFailure } from '../../src/services/submit-failure-diagnosis.js';
import { runtimePluginSandboxConflict } from '../../src/core/runtime-plugin-setting.js';
import {
  clearRuntimePluginRetirementTombstone,
  composeRuntimeHookEnv,
  createRuntimePluginLaunchGeneration,
  freezeRuntimeHostEnv,
  markRuntimePluginStampPending,
  readRuntimePluginRetirementRecord,
  readRuntimePluginRetirementTombstone,
  readRuntimePluginStamp,
  resolveAgentRuntime,
  retireRuntimePluginFreshPane,
  runtimePluginFingerprint,
  runtimePluginRequiresColdStart,
  runtimePluginRetirementGenerationToClear,
  runtimePluginTargetKey,
  runtimePluginWithheldEnvKeys,
  settleRuntimePluginLaunchFailure,
  writeRuntimePluginRetirementTombstone,
  writeRuntimePluginStamp,
} from '../../src/core/agent-runtime.js';
import { deferredPiPromptChannelWithheld } from '../../src/adapters/cli/pi-initial-prompt.js';
import { PI_INITIAL_PROMPT_FILE_ENV } from '../../src/adapters/cli/pi-initial-prompt-extension.js';
import {
  ATOMCODE_MCP_SERVERS_ENV,
  buildAtomcodeDynamicMcpServersEnv,
  resolveAtomcodeLaunchAdditionalDirs,
} from '../../src/adapters/cli/atomcode.js';
import { isModelRemovalAbort, modelRemovalReceiptKey, shouldInterruptRemovedModel } from '../../src/core/model-removal-interrupt.js';
import { takeCodexModelPinApply } from '../../src/core/worker-launch-model.js';
import { CODEX_MODEL_POLICY_ERROR_CODE, CODEX_MODEL_UNAVAILABLE_ERROR_CODE, CODEX_RATE_LIMIT_ERROR_CODE } from '../../src/services/codex-transcript.js';
import { CodexAppEngineRootWaitCancelled } from '../../src/services/codex-app-engine-identity.js';
import { antigravitySupersededHostDeferIndex, attributableSupersededFinalMarkers, finalBridgeSendMarkerCoversOwnThread, isBridgeNothingToSendFinal, isFinalBridgeSendMarker, parseTrailingBridgeNeedsInput, stripTrailingBridgeSentinelLine } from '../../src/services/bridge-fallback-gate.js';
import { resolveAbsorbedTurnCoverage } from '../../src/core/turn-absorption.js';
import { compatibleAuthorityPrincipal } from '../../src/core/active-turn-authority.js';
import { bytecloudBrokerEnabled } from '../../src/core/identity-policy.js';
import { buildSessionChildEnv } from '../../src/core/env-policy.js';
import { TurnSendLedger } from '../../src/services/turn-send-ledger.js';
import { isStructuredNoticeProtocolMessage } from '../../src/services/structured-notice-protocol.js';
import { rewindableErrorCode, transcriptTurnFailedWithoutOutput } from '../../src/core/failed-turn-rewind.js';
import { pruneRewindBackupsBeside, registerRewindBackup, rewindBackupDirForSession } from '../../src/core/rewind-backup-retention.js';
import { readTraexCatalogWithRetry } from '../../src/services/traex-model-catalog-retry.js';
import { deserializeTraexModelLoadSnapshot } from '../../src/services/traex-model-load-cache.js';
import { traexAutoModelPolicyKey, traexAutoModelPreflightEnabled } from '../../src/services/traex-auto-model.js';
import { traexStartupInputReady } from '../../src/core/traex-startup-input.js';
import { TraexNativeContinuationTracker } from '../../src/core/traex-native-continuation.js';
import { TraexRetiredOwnerIdleGate } from '../../src/core/traex-retired-owner-idle.js';
import { prepareTraexPasteContext } from '../../src/core/traex-native-context.js';
import {
  ANTIGRAVITY_PROGRAM_STATUS_BUSY_REFRESH_MAX_MS,
  decideFirstPromptTimeoutProgramStatus,
  programStatusHoldReasonForBusyProbe,
  shouldFireIdleAfterAntigravityQuietFlush,
  shouldReleaseHeldWorkingAfterAntigravityInterrupted,
  shouldReleaseStaleAntigravityWorkingForBusyProbe,
} from '../../src/core/program-status-gate.js';
import { decideArgvFirstTurnGate, effectiveArgvStartDeadlineMs } from '../../src/core/argv-first-turn-gate.js';
import {
  isArgvFirstTurnTypeAheadBooted,
  matchesFirstWritePrompt,
  shouldArmArgvFirstTurnTypeAheadRecheck,
  shouldFlushTypeAheadOnBusyFirstPromptTimeout,
} from '../../src/utils/input-gate.js';
import { traexTerminalInputBlocked } from '../../src/services/traex-terminal-session.js';
import {
  TRAEX_FIRST_PROMPT_SLOW_POLL_MS,
  TraexFirstPromptReadinessPoller,
  TraexNativeViewportEvidenceStore,
  TraexNativeViewportRefreshController,
  isTraexWebInputSettled,
  isValidPaneDimensions,
  nextTraexFirstPromptPollDelayMs,
  paneDimensionsEqual,
  stageNativeViewportInTempRendererSync,
} from '../../src/core/traex-first-prompt-readiness.js';
import { DEFAULT_RENDER_COLS, DEFAULT_RENDER_ROWS } from '../../src/utils/render-dimensions.js';
import { WebTerminalInputController, WebTerminalInputWireState } from '../../src/core/web-terminal-input-controller.js';
import {
  BackgroundTurnAuthorityHold,
  LegacyAgentAckPairer,
  applyClaudeTranscriptEventToAuthorityHold,
  isDeferrableAuthorityReleaseReason,
  isVisibleTurnBoundaryRelease,
} from '../../src/core/background-turn-authority.js';
import { backgroundTaskSettledIds, eventTimeMs, isClaudeMemoryToolUse, isClaudeTurnDurationEvent } from '../../src/services/claude-transcript.js';
import { BusyReadyDeferralTracker, BusyReadyLogThrottle, IdleProbeSkipLogThrottle } from '../../src/utils/busy-ready-deferral.js';
import { hasAcceptedFrozenWriteEvidence, trackAcceptedPtyWrites } from '../../src/utils/input-write-evidence.js';
import { ClaudePermissionNoticeTracker } from '../../src/services/claude-action-prompt.js';
import {
  inspectAntigravityAccounts,
  reconcileActiveAntigravityToken,
  resolveAntigravitySpawnStoreOptions,
} from '../../src/services/antigravity-accounts.js';
import {
  normalizeBackgroundTranscriptPath,
  normalizeBackgroundTranscriptSegments,
  readBackgroundTranscriptChain,
  writeBackgroundTranscriptChain,
} from '../../src/services/background-transcript-chain.js';
import {
  claudeNativeSessionIdFromJsonlPath,
  matchesQueuedActivationTurn,
  proofFromSubmitRecheckResult,
  recheckResultFromProof,
} from '../../src/services/queued-activation-receipts.js';
import {
  isAuthoritativeClaudeTranscriptTurn,
  isAuthoritativeStructuredTranscriptTurn,
  isAuthoritativeSubmitSendMarker,
} from '../../src/services/submit-confirmation.js';
import { sanitizeClaudeInput, findOpenClaudeTranscriptPaths } from '../../src/adapters/cli/claude-code.js';
import { normaliseForFingerprint, findJsonlsContainingFingerprintAcrossProjects } from '../../src/services/claude-transcript.js';
import { compareClaudeTranscriptActivity, sameClaudeTranscriptFile } from '../../src/services/claude-transcript-activity.js';
import { sessionIdFromJsonlPath } from '../../src/services/bridge-rotation-policy.js';
import { removePromptContextForTurn, rekeyPromptContextWithFallback, sessionRulesEnvelopeForTurn, writePromptContext } from '../../src/services/prompt-context-store.js';
import { sessionDeclaredInRollout } from '../../src/services/codex-session-rules.js';
import { LocalPassthroughTurnTracker, isLocalPassthroughTurnEligible } from '../../src/core/local-passthrough-turn.js';
import { isCompactCommandContent, isLocalCliCommand } from '../../src/core/passthrough-commands.js';
import { sanitizeQoderRuntimeMode, validateQoderAvailableCommandsPayload } from '../../src/services/qoder-live-notifications.js';
import { createLiveOwnerSendSignatureProvider } from '../../src/core/plugins/owner-send.js';
import {
  applyLaunchSettingsFromIpc,
  createBackendGenerationFence,
  decideFirstPromptTimeoutGateAction,
  decideResumeFallbackToFresh,
  decideSandboxPaneRelayReattachSafety,
  fenceToGeneration,
  shouldUseBwrapArgsFile,
} from '../../src/core/worker-lifecycle-seams.js';

/** Failed-turn rewind wiring that emitTurnTerminal, flushPending and
 *  handleTermAction call into (see src/worker.ts startFailedTurnRewind):
 *  loaded as the real functions, so a fixture with no rewind in flight keeps
 *  its old behaviour. */
const FAILED_TURN_REWIND_FUNCTIONS = [
  'turnFailedWithoutOutput', 'failedTurnRewindWriteEdge', 'stopHeldFailedTurnRewind',
  'retireInlineRewindSidecar',
  'waitForRetiringCliQuiescence', 'putBackFailedTurnCut', 'dropStoppedRewindMessage',
  'putBackStoppedRewindCutBeforeWrites', 'restartToPutBackCut', 'settleFailedTurnRewindOffQueue',
  'handOverFailedTurnRewind', 'failedTurnTranscriptScope',
  'settleSupersededCheckpointRewind',
];

/** TraeX question-page wiring the hold / idle paths call into (see
 *  src/worker.ts "TraeX native question page"): loaded as the real functions,
 *  so a fixture without a question page keeps its old behaviour. */
const TRAEX_QUESTION_FUNCTIONS = [
  'traexQuestionBridgeActive', 'traexQuestionBlockReported', 'traexQuestionHoldBlocks',
  'traexQuestionHoldsHeldInput', 'notifyTraexQuestionInputHeld', 'traexQuestionHoldsIdle',
  'traexQuestionHoldsQueuedWrite', 'traexQuestionCapture',
  'traexQuestionSubmitGuard',
];
/** Inert stand-in for the worker's TraexQuestionBridge instance (a const, not
 *  a function); a caller that observes it passes its own in `scope`. */
const INERT_TRAEX_QUESTION_BRIDGE = { kick() {}, reset() {}, hasOpenCard: () => false, dispose() {} };
const INERT_BACKGROUND_TASK_TRACKER = {
  backgroundWait: () => 0,
  hasPendingNonPersistentMonitor: () => false,
  pending: () => 0,
  pendingTurnAgents: () => 0,
  liveTaskIds: () => [] as string[],
  liveTasksSnapshot: () => [],
  liveSinceMsValue: () => 0,
  noteMainTurn() {},
  observe() {},
  launch() {},
  settle() {},
  reset() {},
};
const INERT_BACKGROUND_AUTHORITY_HOLD = {
  phase: () => 'IDLE' as const,
  owner: () => undefined,
  liveFloorMs: () => 0,
  holds: () => false,
  isBackgroundHeld: () => false,
  isIdleWaiting: () => false,
  isWakeActive: () => false,
  hasOwnedWork: () => false,
  nextDeadlineMs: () => undefined,
  noteDurationMarkerObserved() {},
  resetDurationMarkerObserved() {},
  isDurationMarkerObserved: () => false,
  isForegroundProvisionalEndObserved: () => false,
  seedPreexistingLiveTasks() {},
  recordHistoricalSettlement() {},
  onForegroundTurnStarted: () => ({ action: 'none' as const }),
  onTaskLaunched: () => ({ action: 'none' as const }),
  onTaskSettled: () => ({ action: 'none' as const }),
  onPendingWakeRemoved: () => ({ action: 'none' as const }),
  onWakeDelivered: () => ({ action: 'none' as const }),
  onForegroundProvisionalEnd() {},
  onForegroundTurnEnded: () => ({ action: 'none' as const }),
  onForegroundTurnTerminal: () => false,
  onWakeTurnProvisionalEnd: () => ({ action: 'none' as const }),
  onWakeTurnActivity() {},
  onWakeTurnEnded: () => ({ action: 'none' as const }),
  onSuperseded: () => ({ action: 'none' as const }),
  onPromptReady: () => ({ action: 'none' as const }),
  onTick: () => ({ action: 'none' as const }),
  clearIfOwner() {},
  reset() {},
};
const INERT_LEGACY_AGENT_ACK_PAIRER = { observe: () => [] as Array<{ taskId: string; kind: 'agent' }>, reset() {} };
/** The worker's away-summary focus controller, doing nothing unless a test supplies its own. */
const INERT_AWAY_SUMMARY_FOCUS = { request() {}, noteSuggestion() {}, beforeDaemonMessage() {}, noteRecap() {}, noteCliTurnStarted() {}, restore() {}, reset() {}, isBlurred: false, isActive: false };

// Some mutation suites chdir after their static imports. Resolve at first use,
// not module import, and key the compiled slice by that actual source path.
function workerSourcePath(): string {
  return join(process.cwd(), 'src/worker.ts');
}

function transpiledWorkerFunction(name: string): string {
  return compiledSlice(workerSourcePath(), `function:${name}`, module => compileWorkerFunction(name, module.ast, module.path));
}

function compileWorkerFunction(name: string, source: ts.SourceFile, sourcePath: string): string {
  const ts = typescript();
  let declaration = source.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === name);
  // Some lifecycle callbacks capture their spawn-local ownership boundary.
  // Execute the real callback with that boundary injected just like globals,
  // without importing the worker or modelling its timeout decision.
  if (!declaration) {
    const visit = (node: ts.Node): void => {
      if (declaration) return;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name
        && node.initializer && ts.isArrowFunction(node.initializer) && ts.isBlock(node.initializer.body)) {
        const arrow = node.initializer;
        declaration = ts.factory.createFunctionDeclaration(
          arrow.modifiers, undefined, name, arrow.typeParameters, arrow.parameters, arrow.type, node.initializer.body,
        );
      } else ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (!declaration) throw new Error(`Missing worker function or callback: ${name}`);
  // Rewrite before transpilation's module classification: an import.meta in
  // an otherwise standalone function would inject module-only boilerplate.
  const transformed = ts.transform(declaration, [context => node => {
    const visit: ts.Visitor = child => {
      if (ts.isPropertyAccessExpression(child) && ts.isMetaProperty(child.expression)
        && child.expression.keywordToken === ts.SyntaxKind.ImportKeyword && child.name.text === 'url') {
        return context.factory.createStringLiteral(pathToFileURL(sourcePath).href);
      }
      return ts.visitEachChild(child, visit, context);
    };
    return ts.visitNode(node, visit) as ts.FunctionDeclaration;
  }]);
  const code = ts.createPrinter().printNode(ts.EmitHint.Unspecified, transformed.transformed[0]!, source);
  transformed.dispose();
  return ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

/**
 * Lazy in-scope defaults for worker module-level state that extracted
 * functions/cases reference via `with (scope)`. A harness that does not stub
 * these would otherwise resolve them to undefined and throw (e.g. iterating an
 * undefined Map). Explicitly supplied scope values always win. Returns
 * `undefined` for keys this does not own so callers keep their own fallbacks.
 */
function defaultScopedWorkerState(scope: Record<string, unknown>, key: string | symbol): unknown {
  if (key === 'applyLaunchSettingsFromIpc') return applyLaunchSettingsFromIpc;
  if (key === 'createBackendGenerationFence') return createBackendGenerationFence;
  if (key === 'decideFirstPromptTimeoutGateAction') return decideFirstPromptTimeoutGateAction;
  if (key === 'decideResumeFallbackToFresh') return decideResumeFallbackToFresh;
  if (key === 'decideSandboxPaneRelayReattachSafety') return decideSandboxPaneRelayReattachSafety;
  if (key === 'fenceToGeneration') return fenceToGeneration;
  if (key === 'shouldUseBwrapArgsFile') return shouldUseBwrapArgsFile;
  if (key === 'codexAppRootCanReceiveSteer') return codexAppRootCanReceiveSteer;
  if (key === 'matchesSteerScope') return matchesSteerScope;
  if (key === 'codexAppSteerFields') return codexAppSteerFields;
  if (key === 'doubaoTurnTools') return (scope[key] ??= new DoubaoTurnTools());
  if (key === 'readClaudeCapacityObservationPrefix') return readClaudeCapacityObservationPrefix;
  if (key === 'readClaudeCapacityObservationAppend') return readClaudeCapacityObservationAppend;
  if (key === 'selectClaudeCapacityObservationReplay') return selectClaudeCapacityObservationReplay;
  if (key === 'assertExecutionCapacityObservationInit') return assertExecutionCapacityObservationInit;
  if (key === 'assertExecutionCapacityObservationIdentity') return assertExecutionCapacityObservationIdentity;
  if (key === 'assertExecutionCapacityObservationMutationAllowed') return assertExecutionCapacityObservationMutationAllowed;
  if (key === 'normalizeBackendType') return normalizeBackendType;
  if (key === 'resolveStructuredBridgeReplyRuntime') return resolveStructuredBridgeReplyRuntime;
  if (key === 'readLatestPiRuntime') return readLatestPiRuntime;
  if (key === 'piRuntimeModelForAttach') return piRuntimeModelForAttach;
  if (key === 'claudeWritableTreeRoot') return claudeWritableTreeRoot;
  if (key === 'scratchViewPath') return scratchViewPath;
  if (['publishPiTranscriptRuntime', 'publishPiRuntimeForAttach', 'publishPiLiveRuntimeObservation', 'readFreshPiSessionState'].includes(String(key))) {
    return loadWorkerFunction(String(key), scope);
  }
  if (key === 'submitFailureChains') return (scope.submitFailureChains ??= createSubmitFailureChainController());
  if (key === 'argvDurableInitialPromptCompletion') return (scope.argvDurableInitialPromptCompletion ??= undefined);
  if (key === 'spawnArgvTurnStartCancelled') return (scope.spawnArgvTurnStartCancelled ??= false);
  // Extracted spawn bodies cross the real tmux gate before their intended stop.
  // Keep that boundary deterministic and I/O-free unless a fixture supplies its
  // own backend implementation; real worker integration tests never use these.
  if (key === 'TmuxBackend') return (scope.TmuxBackend ??= {
    sessionName: () => 'bmx-harness',
    probeSessionForReadIsolation: () => 'missing',
  });
  if (key === 'recordedTmuxSocket') return (scope.recordedTmuxSocket ??= () => undefined);
  if (key === 'resolveManagedTmuxPlacement') return (scope.resolveManagedTmuxPlacement ??= () => ({ socketName: undefined, probe: 'missing' }));
  if (key === 'resolveTmuxBackendGate') return (scope.resolveTmuxBackendGate ??= () => ({
    probe: 'missing', available: true, reason: '', hasExistingSession: false, existingSessionUnknown: false,
  }));
  if (key === 'resolveTmuxWithHcFallback') return (scope.resolveTmuxWithHcFallback ??= async () => ({ action: 'tmux' }));
  if (key === 'reconcileBiasedReattachProbe') return (scope.reconcileBiasedReattachProbe ??= (frozen: unknown) => frozen);
  if (key === 'resolveTmuxVersionAtSessionBoundary') return (scope.resolveTmuxVersionAtSessionBoundary ??= () => null);
  if (key === 'resolveTmuxStartupServerVersion') return (scope.resolveTmuxStartupServerVersion ??= () => null);
  if (key === 'tmuxSupportsRemainOnExitFailed') return (scope.tmuxSupportsRemainOnExitFailed ??= () => true);
  if (key === 'observationAttachmentAttempted') return (scope.observationAttachmentAttempted ??= false);
  if (key === 'verifyExecutionCapacityObservationAttachment') return loadWorkerFunction(key, scope);
  if (key === 'bridgeNativeAttributionScope' || key === 'reportUnconsumedBridgeAttribution') return loadWorkerFunction(key, scope);
  // PR #5546 read-only substitute MCP snapshot: refreshCliPluginGeneration now
  // calls this worker-local helper unconditionally; sliced closures erase it.
  if (key === 'readOnlyMcpToolsForInit') return loadWorkerFunction(key, scope);
  if (key === 'substituteReadOnlySupportReason') return substituteReadOnlySupportReason;
  if (key === 'substituteReadOnlyMcpTools') return substituteReadOnlyMcpTools;
  if (key === 'readPluginRegistry') return readPluginRegistry;
  if (key === 'tryRestoreCapacityObservationInputs') return loadWorkerFunction(key, scope);
  if (key === 'authorizeExecutionCapacityObservationTermination') return loadWorkerFunction(key, scope);
  if (key === 'antigravityQuietFooterTaskHolds') return (scope[key] ??= new WeakMap());
  // The recovery's own tests inject its real controller. Older isolated
  // function fixtures have no backend lifecycle and must not start one.
  if (key === 'requestMissingBackendRecovery') return (scope.requestMissingBackendRecovery ??= () => {});
  if (key === 'takeCodexModelPinApply') return takeCodexModelPinApply;
  if (key === 'missingBackendRecovery') return (scope.missingBackendRecovery ??= { dispose() {} });
  if (key === 'automaticScheduledInputTask') return automaticScheduledInputTask;
  if (key === 'scheduledRecoveryInputTask') return scheduledRecoveryInputTask;
  if (key === 'promoteInteractiveInputPastQuotaSchedules') return promoteInteractiveInputPastQuotaSchedules;
  if (key === 'isHeldBotInput') return isHeldBotInput;
  if (key === 'visibleTurnInputAllowsTypeAhead') return visibleTurnInputAllowsTypeAhead;
  if (key === 'waitsForVisibleTurnOnly') return waitsForVisibleTurnOnly;
  if (key === 'isQueuedScheduleRun') return isQueuedScheduleRun;
  if (key === 'coalesceAutomaticScheduledInputs') return coalesceAutomaticScheduledInputs;
  if (key === 'parseScheduledTurnId') return parseScheduledTurnId;
  if (key === 'isCriticalInterruptKey') return isCriticalInterruptKey;
  if (key === 'revalidateRestoredTaskContinuation') return revalidateRestoredTaskContinuation;
  if (key === 'isUnsentInputReplayable') return isUnsentInputReplayable;
  if (key === 'removeTakenUnsentInputs') return removeTakenUnsentInputs;
  if (key === 'pendingMessages') return (scope.pendingMessages ??= []);
  // Init cases reach the stale-runner deferred-prompt tail; give scopes that do
  // not model Codex freshness a real queue in the current state so the seam
  // behaves like production instead of reading undefined.
  if (key === 'freshnessInputQueue') {
    return (scope.freshnessInputQueue ??= new CodexRunnerFreshnessInputQueue(
      () => ((scope.codexRunnerFreshness as string | undefined) ?? 'current') as any,
      state => { scope.codexRunnerFreshness = state; },
      () => (scope.initPromptMaterialized ? undefined : scope.cliSpawnGeneration) as number | undefined,
    ));
  }
  if (key === 'pluginSkillCatalogWriteSequence' || key === 'deliveredPluginSkillCatalogWriteSequence') {
    return (scope[key] ??= 0);
  }
  if (key === 'pluginSkillCatalogWriteSequences') return (scope[key] ??= new WeakMap());
  if (key === 'pendingAdoptMessages') return (scope.pendingAdoptMessages ??= []);
  if (key === 'pendingRawInputs') return (scope.pendingRawInputs ??= []);
  // Extracted error paths call logError; honour an explicit scope stub, else no-op.
  if (key === 'logError') return (scope.logError ??= () => {});
  if (key === 'restoredUnsentInputs') return (scope.restoredUnsentInputs ??= new Set());
  if (key === 'scheduledInputReceipts') return (scope.scheduledInputReceipts ??= new Map());
  if (key === 'scheduledAdmissionWrites') return (scope.scheduledAdmissionWrites ??= new Set());
  if (key === 'bridgeTurnUsageSeq') return (scope.bridgeTurnUsageSeq ??= new WeakMap());
  if (key === 'currentUsageLimitTurnSeq') return loadWorkerFunction(key, scope);
  if (key === 'rememberBridgeTurnUsageSeq' || key === 'noteBridgeTurnCompleted') return loadWorkerFunction(key, scope);
  if (key === 'holdAutomaticScheduleForQuota' || key === 'automaticScheduleQuotaIsActive') return loadWorkerFunction(key, scope);
  if (key === 'scheduledAdmissionRetryAttempts') return (scope.scheduledAdmissionRetryAttempts ??= new WeakMap());
  if (key === 'stoppedScheduledAdmissionItems' || key === 'literalInvalidatedScheduledAdmissionItems' || key === 'discardedUnwrittenScheduledInputs') return (scope[key] ??= new WeakSet());
  if (['coalescePendingScheduledInputs', 'discardRestoredUnsentInput', 'discardUnwrittenScheduledInput', 'discardScheduledBacklogForStop', 'requestScheduledInputAdmission', 'requestScheduledWriteAdmission', 'runScheduledCliInputWrite', 'scheduledAdmissionIsCurrent', 'scheduledAdmissionCandidate', 'scheduledAdmissionWasStopped', 'scheduledAdmissionWasLiteralInvalidated', 'unsentInputJournalPath', 'cancelScheduledAdmissionRetry', 'scheduleScheduledAdmissionRetry', 'scheduledCliInputWriteHold', 'settleScheduledCliInputHold', 'restoreSuspendedHeldWrite', 'suspendHeldForLiteralWrite', 'invalidateHeldForLiteralWrite', 'heldScheduledWriteIsCurrent', 'retireScheduledTaskItem'].includes(String(key))) return loadWorkerFunction(String(key), scope);
  if (key === 'inFlightKeepaliveFingerprints') {
    return (scope.inFlightKeepaliveFingerprints ??= new Map<string, number>());
  }
  if (key === 'KEEPALIVE_HOOK_CLAIM_MS') {
    return (scope.KEEPALIVE_HOOK_CLAIM_MS ??= 30_000);
  }
  if (key === 'publishedActiveRuntimeSeeded') {
    return (scope.publishedActiveRuntimeSeeded ??= false);
  }
  if (key === 'cliRestartEpoch') return (scope.cliRestartEpoch ??= 0);
  if (key === 'suspendedWriteSeq') return (scope.suspendedWriteSeq ??= 0);
  if (key === 'rpcEngagementFence') {
    return (scope.rpcEngagementFence ??= { invalidate: () => {}, isCurrent: () => true });
  }
  if (key === 'unconfirmedQueuedActivations' || key === 'authorizedQueuedActivationReplays') {
    return (scope[key] ??= new Map());
  }
  // PR #4273 的 worker 重启/控制通道拆除会调用 failPendingAtomcodeControlRequests
  // 遍历 atomcodeControlRequests；提取式 harness 的重启夹具不建模该 Map，给真实
  // 清理函数一个空 Map（no-op）。夹具显式注入时 scope 优先（resolve 首行 key in scope）。
  if (key === 'atomcodeControlRequests') return (scope.atomcodeControlRequests ??= new Map());
  if (key === 'onlyloopsRunnerState') return (scope.onlyloopsRunnerState ??= {});
  if (key === 'onlyloopsControlRequests') return (scope.onlyloopsControlRequests ??= new Map());
  if (key === 'deferredSessionReady') return (scope.deferredSessionReady ??= []);
  if (key === 'holdDeferredSessionReadyForAuthorization') return loadWorkerFunction(key, scope);
  if (key === 'settledAbsorbedTurnsByKey') return (scope.settledAbsorbedTurnsByKey ??= new Map());
  if (key === 'absorbedMarkerWrittenAtMsByKey') return (scope.absorbedMarkerWrittenAtMsByKey ??= new Map());
  if (key === 'resolveAbsorbedTurnCoverage') return resolveAbsorbedTurnCoverage;
  if (key === 'resolveInitEffectivePrompt') return resolveInitEffectivePrompt;
  if (key === 'compatibleAuthorityPrincipal') return compatibleAuthorityPrincipal;
  if (key === 'bytecloudBrokerEnabled') return bytecloudBrokerEnabled;
  if (key === 'antigravitySupersededHostDeferIndex') return antigravitySupersededHostDeferIndex;
  if (key === 'attributableSupersededFinalMarkers') return attributableSupersededFinalMarkers;
  // Queue/terminal fixtures that do not model bridge delivery have no final
  // evidence. Focused marker suites inject the real reader explicitly.
  if (key === 'readSendMarkers') return (scope.readSendMarkers ??= () => []);
  if (key === 'pendingAbsorbedReplyDeliveries') return (scope.pendingAbsorbedReplyDeliveries ??= new Map());
  if (key === 'deferredAbsorbedReplyFinals') return (scope.deferredAbsorbedReplyFinals ??= new Map());
  if (key === 'turnInputCommitDeferredForMaterialization') {
    return (scope.turnInputCommitDeferredForMaterialization ??= new WeakSet());
  }
  if (key === 'cancelledQueuedTurnIds') return (scope.cancelledQueuedTurnIds ??= new Set());
  if (typeof key === 'string' && [
    'rpcTurnsAwaitingActivation', 'rpcTurnsAwaitingActivationIdentities', 'rpcTurnsAwaitingActivationReplayAnchors', 'rpcActiveOwners', 'rpcLifecycleFailClosedOwners', 'rpcLifecycleFailClosedIdentities',
    'rpcTerminalHydrationOwners', 'rpcTerminalHydrationTerminals', 'rpcTerminalHydrationTimers', 'settlingRpcTerminalOwners', 'pendingRpcTurnTerminals', 'ambiguousRpcActivationTokens',
  ].includes(key)) return (scope[key] ??= new Map());
  if (key === 'deferTurnInputCommitUntilSubmission') {
    return (scope.deferTurnInputCommitUntilSubmission ??= () => false);
  }
  if (key === 'stopOwnedProcessesForShutdown') {
    return (scope.stopOwnedProcessesForShutdown ??= async () => true);
  }
  if (key === 'traexFirstPromptReadinessPoller') {
    return (scope.traexFirstPromptReadinessPoller ??= new TraexFirstPromptReadinessPoller());
  }
  // Module-level native-turn completion tracker used by codexBridgeIngest.
  if (key === 'traexTurnCompletion') {
    return (scope.traexTurnCompletion ??= new TraexTurnCompletionTracker());
  }
  // Retired-owner completion-evidence gate referenced by codexBridgeIngest.
  // Older isolated bridge fixtures hand-build a scope without it; a per-scope
  // real gate keeps those functions executable (explicit scope gates win).
  if (key === 'traexRetiredOwnerIdleGate') {
    return (scope.traexRetiredOwnerIdleGate ??= new TraexRetiredOwnerIdleGate());
  }
  // Pure TRAE stale-recovery helper/constant referenced by checkStaleProgramStatus.
  if (key === 'traexStaleRecoveryWithinQuietWindow') return traexStaleRecoveryWithinQuietWindow;
  if (key === 'TRAEX_STALE_RECOVERY_MAX_MS') return TRAEX_STALE_RECOVERY_MAX_MS;
  if (key === 'STALE_PROGRAM_STATUS_QUIET_MS') return STALE_PROGRAM_STATUS_QUIET_MS;
  if (key === 'traexNativeViewportEvidence') {
    return (scope.traexNativeViewportEvidence ??= new TraexNativeViewportEvidenceStore());
  }
  if (key === 'traexNativeViewportRefresh') {
    return (scope.traexNativeViewportRefresh ??= new TraexNativeViewportRefreshController());
  }
  if (key === 'traexNativeContinuation') {
    return (scope.traexNativeContinuation ??= new TraexNativeContinuationTracker());
  }
  if (key === 'ANTIGRAVITY_PROGRAM_STATUS_BUSY_REFRESH_MAX_MS') {
    return ANTIGRAVITY_PROGRAM_STATUS_BUSY_REFRESH_MAX_MS;
  }
  if (key === 'observedPaneGridRevision') return (scope.observedPaneGridRevision ??= 0);
  if (key === 'traexControlWriteRevision') return (scope.traexControlWriteRevision ??= 0);
  if (key === 'deferredTerminalTurnStarts') return (scope.deferredTerminalTurnStarts ??= new WeakSet());
  if (key === 'sentTerminalTurnStarts') return (scope.sentTerminalTurnStarts ??= new WeakSet());
  if (key === 'backgroundCotHold') return (scope.backgroundCotHold ??= false);
  if (key === 'daemonCotHoldMayBeActive') return (scope.daemonCotHoldMayBeActive ??= false);
  if (key === 'backgroundTasksTrackedForSiblings') return (scope.backgroundTasksTrackedForSiblings ??= false);
  if (key === 'foldBackgroundUpdatesLive') return scope.foldBackgroundUpdatesLive;
  if (key === 'webTerminalInputGeneration') return (scope.webTerminalInputGeneration ??= 0);
  if (key === 'webTerminalSubmitGeneration') return (scope.webTerminalSubmitGeneration ??= 0);
  if (key === 'rawInputWriteGeneration') return (scope.rawInputWriteGeneration ??= 0);
  if (key === 'lastWrittenCliInputWebSubmitGen') return (scope.lastWrittenCliInputWebSubmitGen ??= 0);
  if (key === 'lastWrittenCliInputRawGen') return (scope.lastWrittenCliInputRawGen ??= 0);
  if (key === 'lastWrittenCliInputSpawnGen') {
    return (scope.lastWrittenCliInputSpawnGen ??= (typeof scope.cliSpawnGeneration === 'number' ? scope.cliSpawnGeneration : 0));
  }
  if (key === 'lastWrittenAntigravityTranscriptAnchor') return scope.lastWrittenAntigravityTranscriptAnchor;
  if (key === 'localAttestedCliProcess') return scope.localAttestedCliProcess;
  if (key === 'lastUsageLimitCaptureTurn') return scope.lastUsageLimitCaptureTurn;
  if (key === 'activeTransientRateLimit') return scope.activeTransientRateLimit;
  // noteWebTerminalInput / flushPending begin a fresh usage-limit turn on every
  // submitted input; scopes that do not model limit detection still need a real
  // tracker so the extracted functions never dereference undefined. Explicit
  // scope-supplied trackers (e.g. the Antigravity screen producer) win.
  if (key === 'usageLimitTracker') {
    return (scope.usageLimitTracker ??= createUsageLimitTracker({
      isRateKindSuppressed: () => false,
      isOutputActive: () => false,
    }));
  }
  // Mirrors the worker's non-authoritative-backend branch: empty snapshot string.
  if (key === 'currentUsageLimitSnapshot') return () => '';
  if (key === 'supportsTaskSummary') return supportsTaskSummary;
  if (key === 'classifyToolActivity') return classifyToolActivity;
  if (key === 'classifyLiveToolActivity') return classifyLiveToolActivity;
  if (key === 'toolActivityDetail') return toolActivityDetail;
  if (key === 'thoughtActivityHeading') return thoughtActivityHeading;
  if (key === 'toolDisplayDetail') return toolDisplayDetail;
  if (key === 'toolResultHint') return toolResultHint;
  if (key === 'foldToolProgressUpdates') return foldToolProgressUpdates;
  if (key === 'liveActivityTools') return (scope.liveActivityTools ??= []);
  if (key === 'liveActivityCounts') return (scope.liveActivityCounts ??= {});
  if (key === 'liveActivityThoughts') return (scope.liveActivityThoughts ??= 0);
  if (key === 'toolProgressRunningIds') return (scope.toolProgressRunningIds ??= new Set<string>());
  if (key === 'updateLiveActivity' || key === 'currentLiveActivity' || key === 'resetLiveActivity') {
    return (scope[key] ??= loadWorkerFunction(key, scope));
  }
  // Real CLI-family predicate for extracted IPC cases; explicit scope stubs win.
  if (key === 'isCodexAppCliId') return (scope.isCodexAppCliId as ((id: string | null | undefined) => boolean) | undefined) ?? isCodexAppCliId;
  if (key === 'isClaudeFamilyCliId') return (scope.isClaudeFamilyCliId as ((id: string | null | undefined) => boolean) | undefined) ?? isClaudeFamilyCliId;
  if (key === 'isClaudeMemoryToolUse') return (scope.isClaudeMemoryToolUse as typeof isClaudeMemoryToolUse | undefined) ?? isClaudeMemoryToolUse;
  if (key === 'boundedPublicCommentary') return boundedPublicCommentary;
  if (key === 'antigravityNativeQuotaLog') return scope.antigravityNativeQuotaLog;
  if (key === 'antigravityFoldedReconcilePending') return scope.antigravityFoldedReconcilePending;
  if (key === 'ANTIGRAVITY_FOLDED_RECONCILE_INITIAL_DELAY_MS') return 50;
  if (key === 'ANTIGRAVITY_FOLDED_RECONCILE_MAX_DELAY_MS') return 1_000;
  if (key === 'ANTIGRAVITY_FOLDED_RECONCILE_MAX_ATTEMPTS') return 20;
  if (key === 'ANTIGRAVITY_FOLDED_RECONCILE_MAX_WATCH_WAKEUPS') return 50;
  if (key === 'ANTIGRAVITY_FOLDED_RECONCILE_MAX_WINDOW_MS') return 15_000;
  if (key === 'antigravityQuotaState') {
    if (!scope.antigravityQuotaState) {
      const state = createAntigravityQuotaStateMachine();
      if (scope.antigravityQuotaHistory !== undefined
        || scope.antigravityActiveQuota !== undefined
        || scope.antigravityQuotaCursor !== undefined) {
        state.restore({
          history: scope.antigravityQuotaHistory as any,
          activeQuota: scope.antigravityActiveQuota as any,
          cursor: scope.antigravityQuotaCursor as any,
        });
      }
      const tracker = scope.usageLimitTracker as { addTurnListener?: (fn: (ev: any) => void) => () => void } | undefined;
      tracker?.addTurnListener?.(ev => {
        if (ev.kind === 'beginTurn') {
          scope.activeTransientRateLimit = undefined;
          const adapter = scope.cliAdapter as { id?: string; runnerFramedInput?: boolean } | undefined;
          if (!adapter || (adapter.id === 'antigravity' && !adapter.runnerFramedInput)) {
            state.beginTurn(ev.snapshot);
          }
        } else if (ev.kind === 'answered') {
          const adapter = scope.cliAdapter as { id?: string; runnerFramedInput?: boolean } | undefined;
          if (!adapter || (adapter.id === 'antigravity' && !adapter.runnerFramedInput)) {
            const readQuota = scope.readAntigravityNativeQuota as (() => any) | undefined;
            state.noteTurnAnswered(readQuota?.());
          }
        }
      });
      scope.antigravityQuotaState = state;
    }
    return scope.antigravityQuotaState;
  }
  if (key === 'backgroundAuthorityHold') return INERT_BACKGROUND_AUTHORITY_HOLD;
  if (key === 'legacyAgentAckPairer') return INERT_LEGACY_AGENT_ACK_PAIRER;
  if (key === 'backgroundHoldTimer') return (scope.backgroundHoldTimer ??= null);
  if (key === 'isDeferrableAuthorityReleaseReason') return isDeferrableAuthorityReleaseReason;
  if (key === 'isVisibleTurnBoundaryRelease') return isVisibleTurnBoundaryRelease;
  if (key === 'applyClaudeTranscriptEventToAuthorityHold') return applyClaudeTranscriptEventToAuthorityHold;
  if (key === 'BackgroundTurnAuthorityHold') return BackgroundTurnAuthorityHold;
  if (key === 'LegacyAgentAckPairer') return LegacyAgentAckPairer;
  if (key === 'backgroundTaskSettledIds') return backgroundTaskSettledIds;
  if (key === 'eventTimeMs') return eventTimeMs;
  if (key === 'isClaudeTurnDurationEvent') return isClaudeTurnDurationEvent;
  if (key === 'isExplicitClaudeAdvisorRejection') return isExplicitClaudeAdvisorRejection;
  if (key === 'claudeAdvisorRejectedModel') return claudeAdvisorRejectedModel;
  if (key === 'applyBackgroundAuthorityTransition') return () => {};
  if (key === 'supersedeBackgroundAuthorityHold') return () => {};
  if (key === 'scheduleBackgroundHoldTimer') return () => {};
  if (key === 'clearBackgroundHoldTimer') return () => {};
  // Internal-task parent-park chain added worker-module state read by
  // emitTurnTerminal / acknowledgeNativeInputConsumed / handleRpcTurnTerminal.
  // AST-extracted functions cannot see worker.ts's module-level bindings, so a
  // scope without explicit fixtures gets a stable empty receipt Map plus the
  // exact key tuple helper; the park block then no-ops like master behaviour.
  if (key === 'internalParkNativeReceipts') return (scope.internalParkNativeReceipts ??= new Map());
  if (key === 'internalParkReceiptKey') {
    return (turnId: string, attempt?: number) => JSON.stringify([turnId, attempt ?? null]);
  }
  if (key === 'internalParentParkControl') {
    return scope.internalParentParkControl ??= {
      terminal() {},
      request: async () => ({ outcome: 'refused' as const, reason: 'harness_inert' }),
    };
  }
  return undefined;
}

export function loadWorkerFunction<T extends (...args: any[]) => any>(
  name: string,
  scope: Record<string, unknown>,
): T {
  // Resolve newly split worker dependencies through their real implementations.
  // An unscoped fixture exercises legacy IPC; a supplied v2 scope still runs
  // the production metadata and callback fences.
  const dependencies = new Map<string, unknown>();
  const resolve = (key: string | symbol): unknown => {
    if (key in scope) return scope[key as string];
    if (key === 'activeTurnAuthority') return scope.activeTurnAuthority ??= new ActiveTurnAuthority();
    // Failed non-durable submits now release their exact turn and retire its id.
    // Keep that cleanup real even in fixtures without a live turn or successor.
    if (name === 'dropFailedBridgeMark' && key === 'queuedTypeAheadTurns') return scope.queuedTypeAheadTurns ??= [];
    if (name === 'markTurnRetired' && key === 'retiredTurnIds') return scope.retiredTurnIds ??= new Set<string>();
    if (name === 'dropFailedBridgeMark' && (key === 'releaseActiveTurnAuthority' || key === 'markTurnRetired')) {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'waitsBehindOtherSender') return waitsBehindOtherSender;
    if (key === 'hasQueuedOtherSenderAhead') return hasQueuedOtherSenderAhead;
    // Fixtures without a journal path use the worker's normal no-path guards.
    if (key === 'bridgeTurnJournalFilePath') return () => undefined;
    if (key === 'dropStructuredPendingTurn' || key === 'checkpointCodexAdoptRecovery'
      || key === 'checkpointStructuredBridgeRecovery' || key === 'structuredBridgeJournalPath'
      || key === 'codexAdoptJournalPath' || key === 'restoreStalePendingInterruptionPromotion') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    // Non-startup fixtures retain a real, unarmed per-spawn Pi gate.
    if (key === 'piSubmitReadyGate') return scope.piSubmitReadyGate ??= new PiSubmitReadyGate();
    if (key === 'PiSubmitReadyGate') return PiSubmitReadyGate;
    if (key === 'isPiSubmitReadyEvent') return isPiSubmitReadyEvent;
    if (key === 'shouldArmPiSubmitReadyGate') return shouldArmPiSubmitReadyGate;
    if (key === 'ClaudePermissionNoticeTracker') return ClaudePermissionNoticeTracker;
    if (key === 'captureClaudePermissionNoticeScreen' || key === 'settleTimeoutRestartBeforeFlush' || key === 'settleRestartAtFirstPrompt' || key === 'retireStartedCarryForConfirmedPrompt') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'CompactCodexProgress') return CompactCodexProgress;
    if (key === 'cotToolExitCode') return cotToolExitCode;
    if (key === 'cotToolResultFailed') return cotToolResultFailed;
    if (key === 'isCodexFamilyCliId') return isCodexFamilyCliId;
    if (key === 'sessionLarkTransportEnabled') return larkTransportEnabled;
    // spawnCliBody now uses the identity-aware predicate (private schedules and
    // matching CLI headless keep tool identity). The bun source-slice harness must
    // bind the real implementation or the free variable is undefined.
    if (key === 'larkToolIdentityEnabled') return larkToolIdentityEnabled;
    // Both helpers need the caller's live state, including the current turn's
    // mutable accumulator when the timer or terminal flush fires.
    if (key === 'validatedLaunchEnv' || key === 'appendThinkingEntries') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'WebTerminalInputController') return WebTerminalInputController;
    if (key === 'TmuxPipeBackend') return TmuxPipeBackend;
    if (key === 'WebTerminalInputWireState') return WebTerminalInputWireState;
    if (key === 'webTerminalInputControllers' || key === 'webTerminalAttachInputs') {
      if (!dependencies.has(key)) dependencies.set(key, new Set());
      return dependencies.get(key);
    }
    if (key === 'pendingWebTerminalInput' || key === 'webTerminalInputWireDirty'
      || key === 'webTerminalInputWireState' || key === 'markWebTerminalInputWireUncertain') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'randomUUID') return randomUUID;
    // spawnCliBody references the codex-app resume-pin effort predicate as a
    // free identifier; wire the real pure helper for extracted-function scopes.
    if (key === 'codexAppResumeAppliesPinnedEffort') return codexAppResumeAppliesPinnedEffort;
    if (key === 'createHash') return createHash;
    if (key === 'join') return join;
    if (key === 'findJsonlsContainingFingerprintAcrossProjects') return findJsonlsContainingFingerprintAcrossProjects;
    if (key === 'findOpenClaudeTranscriptPaths') return findOpenClaudeTranscriptPaths;
    if (key === 'compareClaudeTranscriptActivity') return compareClaudeTranscriptActivity;
    if (key === 'sameClaudeTranscriptFile') return sameClaudeTranscriptFile;
    if (key === 'sessionIdFromJsonlPath') return sessionIdFromJsonlPath;
    // workflowLarkBindingMode is a worker-module helper introduced alongside the
    // v3 ephemeral lark identity; extracted spawnCliBody references it as a free
    // identifier. Wire the real function (which honours the scope's
    // isWorkflowWorker stub) plus its GOAL_ENV dependency so the Bun partition
    // harnesses resolve it instead of throwing "not a function".
    if (key === 'workflowLarkBindingMode') return loadWorkerFunction('workflowLarkBindingMode', scope);
    if (key === 'GOAL_ENV') return GOAL_ENV;
    if (key === 'readBackgroundTranscriptChain') return readBackgroundTranscriptChain;
    if (key === 'writeBackgroundTranscriptChain') return writeBackgroundTranscriptChain;
    if (key === 'normalizeBackgroundTranscriptPath') return normalizeBackgroundTranscriptPath;
    if (key === 'normalizeBackgroundTranscriptSegments') return normalizeBackgroundTranscriptSegments;
    if (key === 'clearStatuslineSnapshot') return clearStatuslineSnapshot;
    if (key === 'confirmedTerminalEffortChoice') return () => undefined;
    if (key === 'noteTerminalEffortInput') return () => {};
    // Most extracted input-path fixtures never model a persistent respawn;
    // keep the new reattach reconciliation inert unless a test loads it as
    // the function under test with its own explicit backend/generation scope.
    if (key === 'recoverSessionRenameAfterPersistentReattach') return () => false;
    if (key === 'recoverUnconfirmedSessionRename') return () => false;
    if (key === 'traexQuestionDeliveryOwnsInput') return () => false;
    // Antigravity scheduled-turn recovery is a durable sidecar covered by the
    // focused service tests and the real-worker tmux integration. Unrelated
    // extracted codexBridgeAttach/Ingest fixtures stay on their original path;
    // the entries probe must return an empty list (callers read .length).
    if (key === 'checkpointAntigravityScheduledRecovery') return () => {};
    if (key === 'reconcileAntigravityDaemonStateAfterAttach') return () => {};
    if (key === 'antigravityScheduledEntriesForAttach') return () => [];
    // Unrelated submission fixtures do not model the shared native-input hold;
    // focused hard-block suites load the real function with explicit queues.
    if (key === 'holdNativeInputForHardBlock') return () => {};
    if (key === 'restoreSessionRenameReadiness') return loadWorkerFunction(key, scope);
    // Input-focus guard is inert unless a fixture explicitly models a dialog or
    // draft. This keeps unrelated worker-function tests on their original path.
    if (key === 'sessionInputBlocksDeliveryNow') return () => false;
    if (key === 'recordStructuredInput') return () => {};
    if (key === 'updateSessionTurnNativeAnchor') return () => {};
    if (key === 'classifyRawSessionRotationCommand') return classifyRawSessionRotationCommand;
    if (key === 'resolveRotationSupersededMeta') return resolveRotationSupersededMeta;
    if (key === 'claudeEffortObserver') {
      if (!dependencies.has(key)) dependencies.set(key, new ClaudeEffortObserver());
      return dependencies.get(key);
    }
    if (key === 'terminalEffortTracker') {
      if (!dependencies.has(key)) dependencies.set(key, new TerminalEffortChoiceTracker());
      return dependencies.get(key);
    }
    if (key === 'minimaxCompactQueueSuppressesPromptReady') return minimaxCompactQueueSuppressesPromptReady;
    if (key === 'config') return { terminalEffortWriteback: false };
    if (key === 'contractTerminalStatus') return contractTerminalStatus;
    if (key === 'executionObserverSupported') return executionObserverSupported;
    if (key === 'isNativeReasoningEffort') return isNativeReasoningEffort;
    // PR #4740 made the shared ACP runtime marker gate CLI-aware; sliced
    // worker functions lose the module import, so the harness supplies the
    // real predicate for scopes that do not stub it (atomcode-runtime etc.).
    if (key === 'isNativeReasoningEffortForCli') return isNativeReasoningEffortForCli;
    if (key === 'sanitizeQoderRuntimeMode') return sanitizeQoderRuntimeMode;
    if (key === 'validateQoderAvailableCommandsPayload') return validateQoderAvailableCommandsPayload;
    if (key === 'readNativeReasoningFooter') return readNativeReasoningFooter;
    if (key === 'readGrokRuntimeObservation') return readGrokRuntimeObservation;
    if (typeof key === 'string' && Object.hasOwn(runtimeReservation, key)) return (runtimeReservation as Record<string, unknown>)[key];
    if (key === 'isRemoteBackendType') return isRemoteBackendType;
    // PR #4241 passes a policy-filtered baseEnv into cliAdapter.buildArgs at
    // the spawnCliBody call site; the extracted function's free variable must
    // resolve to the real env builder instead of an undefined global (Bun shard
    // worker-traex-snapshot-initial-prompt exercises this arguments eval).
    if (key === 'buildSessionChildEnv') return buildSessionChildEnv;
    // PR #4757's --add-dir wiring calls migrateLegacySandboxFields inside the
    // pre-buildArgs block of the extracted spawnCliBody; wire the real helper
    // so the AST-evaluated function resolves it (Bun shard
    // worker-traex-snapshot-initial-prompt exercises this call).
    if (key === 'migrateLegacySandboxFields') return migrateLegacySandboxFields;
    // spawnCliBody now enters the credential synchronization seam even for a
    // non-sandbox spawn (the helper itself no-ops). Preserve an explicit legacy
    // writeWorkerSendCred stub when a fixture owns one; otherwise forward to
    // the real helper so the AST-extracted function never sees an undefined
    // import. This is exercised by the Bun worker-traex spawn-body partition.
    if (key === 'syncWorkerSendCredForSpawn') return (input: {
      sessionDataDir: string; sandboxRequested: boolean;
      cred: Parameters<typeof realSyncWorkerSendCredForSpawn>[0]['cred'];
      onWarning?: (error: Error) => void;
    }) => {
      const legacy = scope.writeWorkerSendCred;
      if (typeof legacy === 'function') return legacy(input.sessionDataDir, input.cred);
      return realSyncWorkerSendCredForSpawn(input);
    };
    if (key === 'ATOMCODE_MCP_SERVERS_ENV') return ATOMCODE_MCP_SERVERS_ENV;
    // buildWorkerDarwinIsolationPolicyDigest now returns the current digest plus
    // the #5410 scratch compatibility alias via the Set variant; the AST-extracted
    // function cannot see worker.ts's import, so wire the real helper (Bun
    // wiki-session-injection P2-3 exercises this).
    if (key === 'isolationPanePolicyDigestSet') return isolationPanePolicyDigestSet;
    if (key === 'buildAtomcodeDynamicMcpServersEnv') return buildAtomcodeDynamicMcpServersEnv;
    if (key === 'resolveAtomcodeLaunchAdditionalDirs') return resolveAtomcodeLaunchAdditionalDirs;
    // PR #4811's Codex Home pin calls these inside extracted worker functions
    // (engageCodexRpc / spawnCliBody / handleContractDaemonMessage); the
    // AST-evaluated scope cannot see worker.ts's module imports. Wire the real
    // pure helpers for both Node/vitest and Bun harness paths.
    if (key === 'envSandboxMode') return envSandboxMode;
    if (key === 'fileSandboxOnlyMode') return fileSandboxOnlyMode;
    if (key === 'withoutReplySecrets') return withoutReplySecrets;
    if (key === 'validateCodexConfigHome') return validateCodexConfigHome;
    // Runtime-plugin lifecycle predicates/helpers are module imports invisible to
    // the AST-extracted spawnCliBody; wire the real pure implementations (and
    // the stamp primitives) so Bun harness shards resolve them. The plugin-gated
    // calls only run when a caller supplies runtimePlugin.
    if (key === 'runtimePluginSandboxConflict') return runtimePluginSandboxConflict;
    if (key === 'runtimePluginWithheldEnvKeys') return runtimePluginWithheldEnvKeys;
    if (key === 'deferredPiPromptChannelWithheld') return deferredPiPromptChannelWithheld;
    if (key === 'PI_INITIAL_PROMPT_FILE_ENV') return PI_INITIAL_PROMPT_FILE_ENV;
    if (key === 'freezeRuntimeHostEnv') return freezeRuntimeHostEnv;
    if (key === 'composeRuntimeHookEnv') return composeRuntimeHookEnv;
    if (key === 'createRuntimePluginLaunchGeneration') return createRuntimePluginLaunchGeneration;
    if (key === 'resolveAgentRuntime') return resolveAgentRuntime;
    if (key === 'retireRuntimePluginFreshPane') return retireRuntimePluginFreshPane;
    if (key === 'settleRuntimePluginLaunchFailure') return settleRuntimePluginLaunchFailure;
    if (key === 'readRuntimePluginStamp') return readRuntimePluginStamp;
    if (key === 'runtimePluginRequiresColdStart') return runtimePluginRequiresColdStart;
    if (key === 'runtimePluginFingerprint') return runtimePluginFingerprint;
    if (key === 'runtimePluginRetirementGenerationToClear') return runtimePluginRetirementGenerationToClear;
    if (key === 'runtimePluginTargetKey') return runtimePluginTargetKey;
    if (key === 'writeRuntimePluginStamp') return writeRuntimePluginStamp;
    if (key === 'markRuntimePluginStampPending') return markRuntimePluginStampPending;
    if (key === 'writeRuntimePluginRetirementTombstone') return writeRuntimePluginRetirementTombstone;
    if (key === 'readRuntimePluginRetirementRecord') return readRuntimePluginRetirementRecord;
    if (key === 'readRuntimePluginRetirementTombstone') return readRuntimePluginRetirementTombstone;
    if (key === 'clearRuntimePluginRetirementTombstone') return clearRuntimePluginRetirementTombstone;
    if (key === 'shouldCaptureSpawnReproduceCommand') return shouldCaptureSpawnReproduceCommand;
    if (key === 'selectReproduceLaunch') return selectReproduceLaunch;
    if (key === 'buildReproduceCommand') return buildReproduceCommand;
    if (key === 'locateOnPath') return locateOnPath;
    // sessionTmpRoot is pinned in the init handler; the AST-extracted function
    // cannot see worker.ts's module import, so wire the real setter (Bun shard
    // worker-absorbed-reply / queued-activation-reattach exercise init).
    if (key === 'setWorkerSessionTempRoot') return setWorkerSessionTempRoot;
    // startAndRecordSessionMcpGatewayHost builds the live owner-send signature
    // provider (PR #5510); the AST-extracted function cannot see worker.ts's
    // import, so wire the real factory. Its loadBot/loadGlobal closures resolve
    // loadBotConfigs/readGlobalConfig from the fixture scope.
    if (key === 'createLiveOwnerSendSignatureProvider') return createLiveOwnerSendSignatureProvider;
  if (key === 'inputForcesSerialTurn') return inputForcesSerialTurn;
    if (key === 'queuedInputContainsMergedSources') return queuedInputContainsMergedSources;
    if (key === 'antigravityPtyBoardTurnBlocksTypeAhead') return antigravityPtyBoardTurnBlocksTypeAhead;
    if (key === 'promptReadinessRevision') return scope.promptReadinessRevision ??= 0;
    if (key === 'traexCatalogEmptyNoticeTurns') return scope.traexCatalogEmptyNoticeTurns ??= new WeakMap();
    if (key === 'busyReadyDeferral') return scope.busyReadyDeferral ??= new BusyReadyDeferralTracker();
    if (key === 'busyReadyLogThrottle') return scope.busyReadyLogThrottle ??= new BusyReadyLogThrottle();
    if (key === 'idleProbeSkipLogThrottle') return scope.idleProbeSkipLogThrottle ??= new IdleProbeSkipLogThrottle();
    if (key === 'localPassthroughTurnTracker') return scope.localPassthroughTurnTracker ??= new LocalPassthroughTurnTracker();
    if (key === 'isLocalPassthroughTurnEligible') return isLocalPassthroughTurnEligible;
    if (key === 'isLocalCliCommand') return isLocalCliCommand;
    if (key === 'isCompactCommandContent') return isCompactCommandContent;
    // Module-level keep-alive provenance state shared with the message-handler
    // proxy; explicit scope stubs still take precedence.
    const keepaliveDefault = defaultScopedWorkerState(scope, key);
    if (keepaliveDefault !== undefined) return keepaliveDefault;
    if (key === 'stripTrailingBridgeSentinelLine') return stripTrailingBridgeSentinelLine;
    if (key === 'parseTrailingBridgeNeedsInput') return parseTrailingBridgeNeedsInput;
    if (key === 'isFinalBridgeSendMarker') return isFinalBridgeSendMarker;
    if (key === 'isDutyTurn') return isDutyTurn;
    if (key === 'hasDutyPublishPermission') return hasDutyPublishPermission;
    if (key === 'privateTurnBlocksSuccessor') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'finalBridgeSendMarkerCoversOwnThread') return finalBridgeSendMarkerCoversOwnThread;
    if (key === 'isStructuredNoticeProtocolMessage') return isStructuredNoticeProtocolMessage;
    // flushPending observes accepted PTY write bytes through this util; the
    // AST-extracted function cannot see worker.ts's module import, so wire the
    // real implementation for both the Node/vitest and Bun harness paths.
    if (key === 'trackAcceptedPtyWrites') return trackAcceptedPtyWrites;
    if (key === 'hasAcceptedFrozenWriteEvidence') return hasAcceptedFrozenWriteEvidence;
    if (key === 'decideFirstPromptTimeoutProgramStatus') return decideFirstPromptTimeoutProgramStatus;
    if (key === 'programStatusHoldReasonForBusyProbe') return programStatusHoldReasonForBusyProbe;
    if (key === 'shouldFireIdleAfterAntigravityQuietFlush') return shouldFireIdleAfterAntigravityQuietFlush;
    if (key === 'shouldReleaseHeldWorkingAfterAntigravityInterrupted') return shouldReleaseHeldWorkingAfterAntigravityInterrupted;
    if (key === 'shouldReleaseStaleAntigravityWorkingForBusyProbe') return shouldReleaseStaleAntigravityWorkingForBusyProbe;
    // Argv first-turn start gate: the extracted worker function delegates to
    // these pure state-machine helpers; wire the real implementations.
    if (key === 'decideArgvFirstTurnGate') return decideArgvFirstTurnGate;
    if (key === 'effectiveArgvStartDeadlineMs') return effectiveArgvStartDeadlineMs;
    // PR #4914 routed firstWriteScreen's prompt matching through the shared
    // matchesFirstWritePrompt helper. The AST-extracted function cannot see
    // worker.ts's module import; wire the real input-gate predicates for both
    // Node/vitest and Bun harness paths (TraeX 90s/inflight fixtures load the
    // real firstWriteScreen and otherwise resolve the free variable to undefined).
    if (key === 'matchesFirstWritePrompt') return matchesFirstWritePrompt;
    if (key === 'isArgvFirstTurnTypeAheadBooted') return isArgvFirstTurnTypeAheadBooted;
    if (key === 'shouldArmArgvFirstTurnTypeAheadRecheck') return shouldArmArgvFirstTurnTypeAheadRecheck;
    if (key === 'shouldFlushTypeAheadOnBusyFirstPromptTimeout') return shouldFlushTypeAheadOnBusyFirstPromptTimeout;
    if (key === 'paneReplyDeliveryFromProcessTree') return paneReplyDeliveryFromProcessTree;
    if (key === 'REPLY_DELIVERY_ENV') return REPLY_DELIVERY_ENV;
    if (key === 'rewindableErrorCode') return rewindableErrorCode;
    if (key === 'transcriptTurnFailedWithoutOutput') return transcriptTurnFailedWithoutOutput;
    if (key === 'pruneRewindBackupsBeside') return pruneRewindBackupsBeside;
    if (key === 'PurgeContinuationLease') return PurgeContinuationLease;
    if (key === 'captureTraexPromptCheckpoint') return captureTraexPromptCheckpoint;
    if (key === 'inspectTraexFailedPrompt') return inspectTraexFailedPrompt;
    if (key === 'withTraexFailedPrompt') return withTraexFailedPrompt;
    if (key === 'traeSessionsRoot') return traeSessionsRoot;
    if (key === 'rewindBackupDirForSession') return rewindBackupDirForSession;
    if (key === 'registerRewindBackup') return registerRewindBackup;
    if (key === 'readTraexCatalogWithRetry') return readTraexCatalogWithRetry;
    if (key === 'deserializeTraexModelLoadSnapshot') return deserializeTraexModelLoadSnapshot;
    if (key === 'parseTestMsEnv') return parseTestMsEnv;
    // Replay screen-evidence gate judges ANSI-stripped visible text; wire the
    // real pure stripper so extracted scheduleSubmitFailureNotify resolves it.
    if (key === 'stripAnsiScreenText') return stripAnsiScreenText;
    if (key === 'isAbsolute') return isAbsolute;
    if (key === 'traexAutoModelPolicyKey') return traexAutoModelPolicyKey;
    if (key === 'traexAutoModelPreflightEnabled') return traexAutoModelPreflightEnabled;
    if (key === 'traexCatalogReadInFlight') return scope.traexCatalogReadInFlight ??= new Map();
    if (key === 'traexPreflightTimeoutMs') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'requestHostTraexLoadSnapshot') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'unwrapTraexModelLoadRead') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'currentTraexLoadRead') {
      // Legacy preflight fixtures mock the snapshot-only API. Forward directly
      // without adding an extra Promise hop so Bun fake-timer microtask drains
      // match the direct-read path; unwrapTraexModelLoadRead normalizes it.
      if (typeof scope.currentTraexLoadSnapshot === 'function') {
        return (...args: unknown[]) => (scope.currentTraexLoadSnapshot as any)(...args);
      }
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'reconcileTraexModelCatalog') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'currentTraexLoadSnapshot') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'traexQuestionFlowVisible') return traexQuestionFlowVisible;
    if (key === 'antigravityBlockingPageTail') return antigravityBlockingPageTail;
    if (key === 'traexStartupInputReady') return traexStartupInputReady;
    if (key === 'traexTerminalInputBlocked') return traexTerminalInputBlocked;
    if (key === 'TRAEX_FIRST_PROMPT_SLOW_POLL_MS') return TRAEX_FIRST_PROMPT_SLOW_POLL_MS;
    if (key === 'isTraexWebInputSettled') return isTraexWebInputSettled;
    if (key === 'isValidPaneDimensions') return isValidPaneDimensions;
    if (key === 'nextTraexFirstPromptPollDelayMs') return nextTraexFirstPromptPollDelayMs;
    if (key === 'paneDimensionsEqual') return paneDimensionsEqual;
    if (key === 'stageNativeViewportInTempRendererSync') return stageNativeViewportInTempRendererSync;
    if (key === 'DEFAULT_RENDER_COLS') return DEFAULT_RENDER_COLS;
    if (key === 'DEFAULT_RENDER_ROWS') return DEFAULT_RENDER_ROWS;
    if (key === 'reconcileActiveAntigravityToken') return reconcileActiveAntigravityToken;
    if (key === 'inspectAntigravityAccounts') return inspectAntigravityAccounts;
    if (key === 'resolveAntigravitySpawnStoreOptions') return resolveAntigravitySpawnStoreOptions;
    if (key === 'drainAntigravityTranscript') return drainAntigravityTranscript;
    if (key === 'extractBotmuxMessageLocationTurnId') return extractBotmuxMessageLocationTurnId;
    if (key === 'shouldAcceptAntigravityDiscoveredSessionId') return shouldAcceptAntigravityDiscoveredSessionId;
    if (key === 'antigravityDeferredPreservedFinalSuppressed') return antigravityDeferredPreservedFinalSuppressed;
    if (key === 'antigravityFoldedSuccessorFinalCoversCandidate') return antigravityFoldedSuccessorFinalCoversCandidate;
    if (key === 'antigravityPreviewSuppressedByFinalSend') return antigravityPreviewSuppressedByFinalSend;
    if (key === 'buildAntigravityDeferredPreservedBatch') return buildAntigravityDeferredPreservedBatch;
    if (key === 'resolveAntigravityFoldedSuccessorFinalDelivery') return resolveAntigravityFoldedSuccessorFinalDelivery;
    if (key === 'shouldDeferAntigravityPreservedFinal') return shouldDeferAntigravityPreservedFinal;
    if (key === 'shouldEmitAntigravityBackgroundReply') return shouldEmitAntigravityBackgroundReply;
    if (key === 'shouldSuppressAntigravityOneShotScheduleFallback') return shouldSuppressAntigravityOneShotScheduleFallback;
    if (key === 'findCompletedAntigravityTurnIdsPaired') return findCompletedAntigravityTurnIdsPaired;
    if (key === 'antigravityTurnFailedWithoutOutput') return antigravityTurnFailedWithoutOutput;
    if (key === 'antigravityTurnAnsweredInTranscript') return antigravityTurnAnsweredInTranscript;
    if (key === 'antigravityPendingCommandCount') return antigravityPendingCommandCount;
    if (key === 'antigravityCursorFromState') return antigravityCursorFromState;
    if (key === 'foldOutstandingCommands') return foldOutstandingCommands;
    if (key === 'clearAntigravityTranscriptTurnState') return clearAntigravityTranscriptTurnState;
    if (key === 'clearOrphanedAntigravityPendingTasks') return clearOrphanedAntigravityPendingTasks;
    if (key === 'confirmAntigravityOrphanRelease') return confirmAntigravityOrphanRelease;
    if (key === 'evaluateAntigravityOrphanReleaseEvidence') return evaluateAntigravityOrphanReleaseEvidence;
    if (key === 'pendingMarkerIdentity') return pendingMarkerIdentity;
    if (key === 'pendingMarkerComponents') return pendingMarkerComponents;
    if (key === 'pendingMarkersCovered') return pendingMarkersCovered;
    if (key === 'isAntigravityConversationFullyIdleInSummaryDb') return isAntigravityConversationFullyIdleInSummaryDb;
    if (key === 'inspectAntigravityConversationIdByPid') return inspectAntigravityConversationIdByPid;
    if (key === 'findAttestedAntigravityConversationId') return findAttestedAntigravityConversationId;
    if (key === 'readProcessStartIdentity') return readProcessStartIdentity;
    if (key === 'readAttestedProcessStartIdentity') {
      return (scope.readProcessStartIdentity as ((pid: number) => string | undefined) | undefined)
        ?? readAttestedProcessStartIdentity;
    }
    if (key === 'parseAbsorbedHostBinding') return parseAbsorbedHostBinding;
    if (key === 'parseSettledAbsorbedTurns') return parseSettledAbsorbedTurns;
    if (key === 'advanceAncestorSessionTurn') return advanceAncestorSessionTurn;
    if (key === 'AntigravityNativeQuotaLog') return AntigravityNativeQuotaLog;
    if (key === 'currentAntigravityNativeQuota') return currentAntigravityNativeQuota;
    if (key === 'supportsAntigravityReadyFooterQuota') return supportsAntigravityReadyFooterQuota;
    if (key === 'isAntigravityIdleComposerScreen') return isAntigravityIdleComposerScreen;
    if (key === 'isAntigravityNativeLimit') return isAntigravityNativeLimit;
    if (key === 'isTransientRateLimit') return isTransientRateLimit;
    if (key === 'reconcileUsageLimitState') return reconcileUsageLimitState;
    if (key === 'cliUsageLimitEpisodeKey') return cliUsageLimitEpisodeKey;
    if (key === 'usageLimitEvidenceKey') return usageLimitEvidenceKey;
    if (key === 'screenshotUsageLimitDedupSuffix') return screenshotUsageLimitDedupSuffix;
    if (key === 'fsWatch') return fsWatch;
    if (key === 'dirname') return dirname;
    if (key === 'readAntigravityNativeQuota') return () => undefined;
    if (key === 'resolveAntigravityProofTranscriptPath') return () => undefined;
    // PR #5370 made restart/kill/control-channel teardown settle an in-flight
    // Codex App compact before a generation bump. Extracted restartCliProcess /
    // killCli harnesses do not exercise compact settlement (covered by the full
    // worker integration suite), so resolve the side-effecting helper to an
    // inert no-op instead of falling through to undefined and throwing.
    if (key === 'settleCodexAppCompactBeforeGenerationChange') return () => {};
    if (key === 'withAntigravityDirectFailureProof') return (limit: unknown) => limit;
    if (key === 'traexQuestionBridge') return INERT_TRAEX_QUESTION_BRIDGE;
    if (key === 'awaySummaryFocus') return INERT_AWAY_SUMMARY_FOCUS;
    if (key === 'backgroundTaskTracker') return INERT_BACKGROUND_TASK_TRACKER;
    // Fold-background support added a thin observe wrapper called from several
    // worker functions (fingerprint switch, rotation, drain paths). Tests that
    // load those functions but do not exercise background-task bookkeeping get
    // an inert no-op instead of an undefined call; a scope can still override it.
    if (key === 'observeClaudeBackgroundTasks') return scope.observeClaudeBackgroundTasks ?? (() => {});
    if (key === 'awaySummaryFocusRefusal') return awaySummaryFocusRefusal;
    if (key === 'isBridgeNothingToSendFinal') return isBridgeNothingToSendFinal;
    // #4103 made spawnCliBody call this atomcode predicate; the extracted
    // function's free variable must resolve to the real pure implementation
    // (returns false for non-atomcode cli ids such as the TraeX gate tests).
    if (key === 'shouldSkipScratchResumeProbe') return shouldSkipScratchResumeProbe;
    // The resume fallback seam receives this predicate as an eagerly evaluated
    // argument; bind the real pure implementation for AST-extracted spawnCliBody.
    if (key === 'cliKeepsExactResumeAcrossRestarts') return cliKeepsExactResumeAcrossRestarts;
    // spawnCliBody's submit-failure diagnosis is a static worker import; bind
    // the real pure implementation for Bun/AST-extracted harness paths.
    if (key === 'diagnoseBackendSubmitFailure') return diagnoseBackendSubmitFailure;
    // #5973 moved the install-root derivation into this layout resolver; the
    // AST-extracted spawnCliBody cannot see worker.ts's static import, so bind
    // the real pure implementation (source/npm layout under the test runtime).
    if (key === 'resolveSandboxInstallLayout') return resolveSandboxInstallLayout;
    // Same for the standalone self-entry/carve filters used deeper in spawnCliBody.
    if (key === 'filterSelfBinaryExecEntries') return filterSelfBinaryExecEntries;
    if (key === 'selectCliExecutableCarveBin') return selectCliExecutableCarveBin;
    // #3952 added model-removal evidence calls inside emitReadyCodexTurns /
    // handleExactTurnInterrupt; extracted-function harnesses resolve the real
    // pure policy instead of falling back to an undefined global.
    if (key === 'isModelRemovalAbort') return isModelRemovalAbort;
    if (key === 'shouldInterruptRemovedModel') return shouldInterruptRemovedModel;
    if (key === 'modelRemovalReceiptKey') return modelRemovalReceiptKey;
    if (key === 'CODEX_MODEL_POLICY_ERROR_CODE') return CODEX_MODEL_POLICY_ERROR_CODE;
    if (key === 'CODEX_MODEL_UNAVAILABLE_ERROR_CODE') return CODEX_MODEL_UNAVAILABLE_ERROR_CODE;
    // PR #4845's Codex App 429 classification references the rate-limit code
    // inside the extracted marker; the control line's cancel path also evaluates
    // this engine error class with instanceof. Both are module imports invisible
    // to the with(scope) eval and must be wired like the other worker symbols.
    if (key === 'CODEX_RATE_LIMIT_ERROR_CODE') return CODEX_RATE_LIMIT_ERROR_CODE;
    if (key === 'CodexAppEngineRootWaitCancelled') return CodexAppEngineRootWaitCancelled;
    // The per-turn receipt Map is worker-module state; an extracted function
    // gets one stable map per harness scope (tests may seed it beforehand).
    if (key === 'modelRemovalReceipts') {
      const scopeRecord = scope as Record<string, unknown>;
      if (!(scopeRecord.modelRemovalReceipts instanceof Map)) {
        scopeRecord.modelRemovalReceipts = new Map();
      }
      return scopeRecord.modelRemovalReceipts;
    }
    if (key === 'TurnSendLedger') return TurnSendLedger;
    if (key === 'frozenImReplyTurn') {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    if (key === 'proofFromSubmitRecheckResult') return proofFromSubmitRecheckResult;
    if (key === 'recheckResultFromProof') return recheckResultFromProof;
    if (key === 'matchesQueuedActivationTurn') return matchesQueuedActivationTurn;
    if (key === 'claudeNativeSessionIdFromJsonlPath') return claudeNativeSessionIdFromJsonlPath;
    if (key === 'isAuthoritativeClaudeTranscriptTurn') return isAuthoritativeClaudeTranscriptTurn;
    if (key === 'isAuthoritativeStructuredTranscriptTurn') return isAuthoritativeStructuredTranscriptTurn;
    if (key === 'isAuthoritativeSubmitSendMarker') return isAuthoritativeSubmitSendMarker;
    if (key === 'randomBytes') return randomBytes;
    if (key === 'prepareCursorManagedWrite') return prepareCursorManagedWrite;
    if (key === 'cursorOpeningBridgeMarkInput') return cursorOpeningBridgeMarkInput;
    if (key === 'createCursorOpeningPromptMarker') return createCursorOpeningPromptMarker;
    if (key === 'applyCursorOpeningPromptMarker') return applyCursorOpeningPromptMarker;
    // flushPending rewrites a parked TraeX paste envelope through this imported
    // module function; the with(scope) slice cannot see worker.ts imports.
    if (key === 'prepareTraexPasteContext') return prepareTraexPasteContext;
    if (key === 'sanitizeClaudeInput') return sanitizeClaudeInput;
    if (key === 'normaliseForFingerprint') return normaliseForFingerprint;
    if (key === 'rekeyPromptContextWithFallback') return rekeyPromptContextWithFallback;
    if (key === 'removePromptContextForTurn') return removePromptContextForTurn;
    if (key === 'sessionRulesEnvelopeForTurn') return scope.sessionRulesEnvelopeForTurn ?? sessionRulesEnvelopeForTurn;
    if (key === 'sessionDeclaredInRollout') return sessionDeclaredInRollout;
    if (key === 'writePromptContext') return writePromptContext;
    if (key === 'antigravityScheduledFrontierFromState') return antigravityScheduledFrontierFromState;
    if (key === 'antigravityStateFromScheduledFrontier') return antigravityStateFromScheduledFrontier;
    if (key === 'reapplyAntigravityScheduledFireRouting') return reapplyAntigravityScheduledFireRouting;


    if (typeof key === 'string' && ['settleManagedOriginGrant', 'attachManagedOriginGrant', 'continuedManagedOriginGrant', 'deferManagedOriginGrant', 'refuseManagedOriginGrantForBinding', 'rpcTurnMayHaveBeenSubmitted', 'noteCancelledQueuedTurn', 'stopTraexLeaseHeartbeat', 'stopCodexRpcEngine', 'failPendingOnlyLoopsControlRequests', 'settledAbsorbedKey', 'rememberSettledAbsorbedTurn', 'currentTurnHasFinalMarker', 'currentTurnHasFinalEvidence', 'resetFinalTransitionRetryBackoff', 'scheduleFinalTransitionRetry', 'finalDeliverySettlementAuthorization', 'advanceQueuedTypeAheadTurnAfterFinal', 'syncSettledAbsorbedTurnsFromParsed', 'retireSkippedQueuedPrefix', 'typeAheadSnapshotAttempts', 'mergeMarkerQueuedTurnIntoMemory', 'retireAntigravityBridgeTurn', 'rebindAntigravityBridgeTurn', 'warnPromptReadySkipped', 'cancelTurnTerminalReadyRecovery', 'recoverDeferredPromptReadyAtTurnTerminal', 'markPromptReadyFromBusyProbe', 'traexNativeStartupInputIsPending', 'traexNativeContinuationActive', 'traexContinuationGrantHoldActive', 'holdStructuredStartLeasesWhileTraexNativeContinuation', 'isTraexTmuxViewportBackend', 'isTraexHcViewportBackend', 'isTraexNativeViewportBackend', 'currentTraexCliLifetimeNonce', 'currentTraexGridRevision', 'currentTraexControlWriteRevision', 'currentTraexInterruptGeneration', 'clearTraexStartupWebRecheck', 'currentWebResizedGridFor', 'syncHcPaneSizeFor', 'invalidateTraexNativeViewportEvidence', 'activeTraexNativeViewportEvidence', 'readTraexStartupViewportScreen', 'traexWebInputSettleStatus', 'traexNativeStartupScreenAdmitsPure', 'traexPromptReadyGateBlocks', 'probeAndPublishTraexNativeViewport', 'scheduleTraexNativeViewportRefreshIfNeeded', 'readinessTrackedInput', 'invalidatePromptReadinessEvidence', 'revokePromptReadiness', 'codexAppRuntimeTypeAheadReady', 'sessionEventMetadata', 'bindSessionObservation', 'bindSessionPhysicalObservation', 'bindSessionExecutionEvent', 'restoreCodexAppContractNativeSession', 'backgroundTranscriptChainFilePath', 'persistBackgroundTranscriptChain', 'latestClosedTranscriptOffset', 'prepareBackgroundTranscriptReplay', 'recordBackgroundTranscriptRotation', 'isClaudeFamilyCli', 'startupProgramStatusBlocksDelivery', 'spawnCliBody', 'deferSessionReadyUntilRuntimeAssigned', 'takeDeferredSessionReady', 'replayDeferredSessionReady', 'clearDeferredSessionReady', 'setCaptureIdentity', 'captureLaunchNoticeAttribution', 'cotEntryWellFormed', 'cotEntryWithoutSentinel', 'clearCodexAppInterruptTarget', 'failPendingAtomcodeControlRequests', 'publishAppliedReasoningSelection', 'publishNativeReasoningFooter', 'publishNativeReasoningObservation', 'notifyTraexCatalogEmpty', 'admitTraexCatalogModelBeforeInput', 'requeueUnsubmittedQueuedActivation', 'acknowledgeQueuedActivationToken', 'authorizeUnconfirmedQueuedActivationReplay', 'restoreMissingFinalNotices', 'durableArgvActivationRecheck', 'observeQueuedActivationReceipt', 'observeUnconfirmedQueuedActivation', 'scheduleSubmitFailureNotify', 'structuredBridgeIs', 'probeDurableArgvSubmission', 'evaluateSpawnArgvTurnStartGate', 'spawnArgvTurnStartEffectiveDeadlineMs', 'reconcileCodebuddyNativeResetAfterRawCommand', 'maybeFollowCodebuddySessionRotation', 'isPiSessionSwitchRawCommand', 'persistCliSessionId', 'notePluginSkillCatalogWrite', 'promoteDeliveredPluginSkillCatalog', 'flushPending', 'hasMinimaxFinalControl', 'deferTurnInputCommitUntilSubmission', 'probeAuthoritativeQueuedActivationEvidence', 'structuredTurnHasFinalSendEvidence', 'observeAuthoritativeClaudeTurnStart', 'observeAuthoritativeStructuredTurnStart', 'noteAntigravityAuthoritativeSession', 'antigravityBridgeReceiptBindingIsAuthoritative', 'acknowledgeAuthoritativeAntigravityInputConsumed', 'acknowledgeNativeInputConsumed', 'claudeActivationTranscriptPathAllowed', 'prepareAntigravityAccountsCredentialMask', 'reconcileAntigravitySpawnAccount', 'confirmAntigravitySpawnAccount', 'currentAntigravityWrittenInput', 'resetAntigravityNativeQuotaLog', 'sampleAntigravityNativeLogInputSequence', 'antigravityExecutorErrorLogEligible', 'cancelAntigravityFoldedReconcilePending', 'baselineAntigravityFooterTasksForActiveTurn', 'reanchorAntigravityTurnBaseline', 'noteAntigravityFooterTaskObservation', 'antigravityFooterTaskEvidenceForActiveTurn', 'accountedAntigravityFooterDaemons', 'recordAntigravityTurnDaemonsOnBaseline', 'syncAntigravityBaselineTurnDaemons', 'hasAntigravityFoldedLiveHoldEvidence', 'armAntigravityFoldedBackgroundHold', 'retainAntigravityFoldedBackgroundHold', 'driveAntigravityFoldedBackgroundHold', 'armAntigravityFoldedReconcilePending', 'tryReconcilePendingAntigravityFoldedTurns', 'foldBackgroundUpdatesInitEnabled', 'foldBackgroundUpdatesEnabled', 'setFoldBackgroundUpdatesLive', 'resetFoldBackgroundUpdatesStateForInit', 'isSuppressedNonTerminalMonitorWake', 'sendTerminalTurnStarted', 'resolveMonitorWakeCotAnchor', 'computeBackgroundCotHold', 'observePendingMonitorWakeCotActivity', 'flushPendingMonitorWakeCotOnTextlessComplete', 'cotTextHead', 'cotOpenToolCallIds', 'cotCapEllipsisIsTerminal', 'completeCotToolResultsAfterCap', 'settleCappedThinkingTools', 'applyAuthoritativeAntigravitySessionId', 'shouldPreserveAntigravitySubmittedTurn', 'currentAntigravityObservedPid', 'resolveAcceptedCurrentAntigravitySessionId', 'antigravityNativeLogReceiptAuthority', 'armLocalPassthroughTurn', 'settlePendingLocalPassthroughTurns', 'stopRemoteRunnerTurn', 'currentClaudePtyStartEvidence', 'snapshotClaudePreStartForLocalPassthrough', 'localPassthroughClaudePreStartBlocksReady', 'clearLocalPassthroughClaudePreStart', 'armLocalPassthroughClaudePreStartTimer', 'visibleTurnClosed', 'visibleTurnHeadAdmissible', 'antigravityFoldedForegroundIdle', 'redriveVisibleTurnInputAtBoundary', 'currentTypeAheadContext', ...TRAEX_QUESTION_FUNCTIONS, ...FAILED_TURN_REWIND_FUNCTIONS, 'logIdleProbeSkipped'].includes(key)) {
      if (!dependencies.has(key)) dependencies.set(key, loadWorkerFunction(key, scope));
      return dependencies.get(key);
    }
    return (globalThis as any)[key];
  };
  const proxy = new Proxy(scope, {
    has: (_target, key) => key !== Symbol.unscopables,
    get: (_target, key) => resolve(key),
    set: (target, key, value) => {
      target[key as string] = value;
      return true;
    },
  });
  // eslint-disable-next-line no-new-func
  return new Function('scope', `with (scope) { ${transpiledWorkerFunction(name)}; return ${name}; }`)(proxy) as T;
}

function compileWorkerMessageCase(name: string, source: ts.SourceFile): string {
  const ts = typescript();
  let clause: ts.CaseClause | undefined;
  function visit(node: ts.Node) {
    if (ts.isSwitchStatement(node) && node.expression.getText(source) === 'msg.type') {
      clause = node.caseBlock.clauses.find((item): item is ts.CaseClause =>
        ts.isCaseClause(item) && ts.isStringLiteral(item.expression) && item.expression.text === name);
    }
    if (!clause) ts.forEachChild(node, visit);
  }
  visit(source);
  if (!clause) throw new Error(`Missing worker IPC case: ${name}`);
  return ts.transpileModule(`async function handle(msg: any) { switch (msg.type) { ${clause.getText(source)} } }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

/** Execute one real IPC case without starting the worker's process listeners. */
export function loadWorkerMessageHandler(name: string, scope: Record<string, unknown>): (message: unknown) => Promise<void> {
  const code = compiledSlice(workerSourcePath(), `message:${name}`, module => compileWorkerMessageCase(name, module.ast));
  const proxy = new Proxy(scope, {
    has: (_target, key) => key !== Symbol.unscopables,
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === 'activeTurnAuthority') return target.activeTurnAuthority ??= new ActiveTurnAuthority();
      // Same lazy module-state defaults as loadWorkerFunction so extracted IPC
      // cases (e.g. prompt_submitted reading the keep-alive map) resolve even
      // when the harness scope does not stub them.
      const scopedDefault = defaultScopedWorkerState(scope, key);
      if (scopedDefault !== undefined) return scopedDefault;
      if (key === 'recordStructuredInput') return () => {};
      if (key === 'recoverSessionRenameAfterPersistentReattach') return () => false;
    if (key === 'recoverUnconfirmedSessionRename') return () => false;
    if (key === 'traexQuestionDeliveryOwnsInput') return () => false;
    if (key === 'checkpointAntigravityScheduledRecovery') return () => {};
    if (key === 'reconcileAntigravityDaemonStateAfterAttach') return () => {};
    if (key === 'antigravityScheduledEntriesForAttach') return () => [];
      if (key === 'isDutyTurn') return isDutyTurn;
      if (key === 'isCompactCommandContent') return isCompactCommandContent;
      if (key === 'privateTurnBlocksSuccessor') return loadWorkerFunction('privateTurnBlocksSuccessor', scope);
      if (key === 'currentTypeAheadContext') return loadWorkerFunction('currentTypeAheadContext', scope);
      if (key === 'updateSessionTurnNativeAnchor') return () => {};
      if (key === 'revokePromptReadiness') return loadWorkerFunction('revokePromptReadiness', scope);
      if (key === 'replayDeferredSessionReady') return loadWorkerFunction('replayDeferredSessionReady', scope);
      if (key === 'restoreMissingFinalNotices') return loadWorkerFunction('restoreMissingFinalNotices', scope);
      if (key === 'refuseManagedOriginGrantForBinding') return loadWorkerFunction(key, scope);
      if (typeof key === 'string' && FAILED_TURN_REWIND_FUNCTIONS.includes(key)) return loadWorkerFunction(key, scope);
      if (key === 'resetFoldBackgroundUpdatesStateForInit') return loadWorkerFunction('resetFoldBackgroundUpdatesStateForInit', scope);
      if (key === 'setFoldBackgroundUpdatesLive') return loadWorkerFunction('setFoldBackgroundUpdatesLive', scope);
      // R4 cursor spawn-credential wiring is referenced by extracted IPC cases
      // (e.g. the argv bridge mark in handleContractDaemonMessage); resolve the
      // real adapter helpers here too, not only in loadWorkerFunction.
      if (key === 'cursorOpeningBridgeMarkInput') return cursorOpeningBridgeMarkInput;
      if (key === 'prepareCursorManagedWrite') return prepareCursorManagedWrite;
      if (key === 'createCursorOpeningPromptMarker') return createCursorOpeningPromptMarker;
      if (key === 'applyCursorOpeningPromptMarker') return applyCursorOpeningPromptMarker;
    // flushPending rewrites a parked TraeX paste envelope through this imported
    // module function; the with(scope) slice cannot see worker.ts imports.
    if (key === 'prepareTraexPasteContext') return prepareTraexPasteContext;
      if (key === 'deserializeTraexModelLoadSnapshot') return deserializeTraexModelLoadSnapshot;
      // PR #4811 Codex Home pin in extracted IPC cases (contract/init paths).
      if (key === 'envSandboxMode') return envSandboxMode;
      if (key === 'fileSandboxOnlyMode') return fileSandboxOnlyMode;
      if (key === 'validateCodexConfigHome') return validateCodexConfigHome;
    // sessionTmpRoot is pinned in the init handler; the AST-extracted function
    // cannot see worker.ts's module import, so wire the real setter (Bun shard
    // worker-absorbed-reply / queued-activation-reattach exercise init).
    if (key === 'setWorkerSessionTempRoot') return setWorkerSessionTempRoot;
    // PR #5256 wires syncClientAssertionApp into the init IPC case; the
    // AST-extracted handler cannot see worker.ts's static module import, so
    // resolve the real registry sync here (Bun worker init/recovery shards).
    if (key === 'syncClientAssertionApp') return syncClientAssertionApp;
    if (key === 'workflowLarkBindingMode') return loadWorkerFunction('workflowLarkBindingMode', scope);
    if (key === 'GOAL_ENV') return GOAL_ENV;
      return (globalThis as any)[key];
    },
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
  return new Function('scope', `with (scope) { ${code}; return handle; }`)(proxy);
}
