import { hasInternalTaskWorkerSession } from '../../src/services/internal-task-transport.js';
import { normalizeReplyFooter, resolveReplyFooterPolicy } from '../../src/services/reply-footer.js';
import { groupContextSharingStatus } from '../../src/services/group-context-settings-store.js';
import { replyFooterPresentation } from '../../src/services/reply-card-render.js';
import { resolveNamedSessionTitle } from '../../src/core/cli-auto-title.js';
import { privateReplyEnabled } from '../../src/core/private-reply.js';
import { fallbackTurnId, isPersonalSubstituteTurn } from '../../src/core/reply-target.js';
import { personalSubstituteOwnerDmTarget } from '../../src/core/personal-substitute-owner-dm-card.js';
import { recordInternalWorkerOutputException } from '../../src/services/internal-task-output-policy.js';
import { InternalParentWaitStore } from '../../src/core/internal-parent-wait.js';
import { beginDelivery, confirmDeliveryAdmission, deliveryAttemptCurrent, deliveryRows, latestDeliveryMatches, messageDeliveryCliSupported, noteDeliveryAdmissionAttempt, observeDelivery, pendingCancellation, rollbackDeliveryAdmissionAttempt } from '../../src/core/message-delivery.js';
/** Execute a production closure with explicit host dependencies, matching the
 * worker-function harness while the pool still has no importable host seam. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type ts from 'typescript';
import { compiledSlice, typescript } from './source-slices.js';
import { controllerForSession } from '../../src/core/session-controller.js';
import { activeSessionKey, sessionAnchorId } from '../../src/core/types.js';
import { larkToolIdentityEnabled } from '../../src/core/lark-tool-binding.js';
import { isCodexAppCliId } from '../../src/adapters/cli/types.js';
import { codexAppRootCanReceiveSteer, codexAppSteerFields } from '../../src/utils/codex-app-steerable.js';
import { contractTerminalStatus, executionObserverSupported, sameExecution, sameRuntime } from '../../src/services/session-contract.js';
import { decideCodexAppSettlementActivationToken, isOrdinaryImExecutionConsumed } from '../../src/services/queued-activation-reconcile.js';
import { hasConfirmedNativeGrokEffort, noteExplicitEffortPreferenceEdit } from '../../src/core/terminal-effort-writeback.js';
import { assertSessionLaunchModelChoiceAllowed, resolveQoderEffortIntent } from '../../src/core/session-model.js';
import { applyRespawnConfigPatch } from '../../src/core/respawn-config-patch.js';
import { blocksAdoptRestart, isExternalTerminalAdoptSession, isRestartableSharedClient } from '../../src/core/shared-adopt.js';
import { isRemoteBackendSession } from '../../src/core/persistent-backend.js';
import { traexHomeFromSpawn } from '../../src/services/transcript-resolver.js';
import { resolveNextForkLaunchFacts } from '../../src/core/assistant-mode.js';
import { cliModelMayKeepReasoningEffort } from '../../src/services/codex-reasoning-effort.js';
import { runtimeStartRefusal } from '../../src/services/runtime-reservation.js';
import { cotMessageFinishStatus } from '../../src/im/lark/cot-message.js';
import { resetStartingCardHealth } from '../../src/core/starting-card-health.js';
import { isStructuredNoticeProtocolMessage } from '../../src/services/structured-notice-protocol.js';
import { hasProvenHandoffActor, resolveFinalOutputHandoffActor } from '../../src/services/final-output-handoff-store.js';
import { nativeFinalPublicationContent } from '../../src/services/output-delivery-journal.js';
import { ProtectedResultStore } from '../../src/services/protected-result-store.js';
import { isLarkOutboundCancelledError, LarkOutboundCancelledError } from '../../src/im/lark/outbound-cancel.js';
import { protectedResultEgressPolicy, protectedResultReadPolicy } from '../../src/core/plugins/mcp/result-egress-policy.js';
import { recordSubstituteRouteReply } from '../../src/services/substitute-route-audit.js';
import {
  botRoundTopicKey,
  collectBotRoundActiveTurnIds,
  recordBotRoundEffectiveReplyIfTracked,
  releaseBotRoundAdmittedTurnIfTracked,
} from '../../src/services/bot-round-guard.js';
import { substituteOwnerDeliveryDecision } from '../../src/core/reply-target.js';
import { checkOutboundText, OUTBOUND_CHECK_TRANSPORT } from '../../src/core/outbound-check.js';
import { sendSubstituteOwnerFinal, SubstituteOwnerSendError } from '../../src/core/substitute-owner-reply.js';
import { hasProtectedSessionMutationOwnership, protectedSessionMutationReasons } from '../../src/core/session-mutation-guard.js';
import { hasBackgroundActivity } from '../../src/core/background-activity.js';
import { hasRecoverableActivationHead } from '../../src/core/deferred-schedule-settlement.js';
import { parseScheduledTurnId } from '../../src/core/scheduled-turn-provenance.js';
import { isProviderRecoveryCli } from '../../src/services/provider-recovery-policy.js';
import { hasStructuredBridgeTurnTerminal } from '../../src/services/turn-terminal-capability.js';
import { ordinaryTurnRecoveryArmed } from '../../src/services/ordinary-turn-recovery.js';
import { sessionCardSandboxMode } from '../../src/adapters/cli/sandbox-mode.js';
import { fileSandboxOnlyMode } from '../../src/adapters/cli/file-sandbox-mode.js';
import { withoutReplySecrets } from '../../src/core/guest-guard/secret-redaction.js';
import { scheduledSessionRun, scheduledSessionRunWithEvidence, settleScheduledSessionRun } from '../../src/core/scheduled-send.js';
import { scheduledResultDeliveryForTurn } from '../../src/core/schedule-result-delivery.js';
import { hasPendingSessionTurns } from '../../src/core/session-turn-queue.js';
import { findScheduleRunTrigger } from '../../src/services/schedule-run-log-store.js';
import { notifySessionClose } from '../../src/features/preview-card/lifecycle-hook.js';
import { acceptQueuedRecoveryReplyCardHandoff } from '../../src/core/reply-card-turn-start.js';
import { dutyStreamingCardSuppressed, isDutyTurn } from '../../src/utils/duty-turn.js';
import {
  recordTurnDeliverySink,
  restoreTurnDeliverySink,
  snapshotTurnDeliverySink,
  syncTurnDeliverySinkFromLedger,
} from '../../src/core/turn-absorption.js';
import { recordGuidanceSteerSuccessor, recordLateGuidanceFailure, recordLateGuidanceFinal, recordSteeredGuidanceFailure, recordSteeredGuidanceFinal } from '../../src/services/private-guidance.js';
import { resolveStaleWindowLaunchModel } from '../../src/core/card-runtime-identity.js';
import { cancelQuotaFallbackChainSwitch } from '../../src/core/quota-fallback-switch-cancel.js';
import { noteNextStepDirectSubmit } from '../../src/core/reply-card-turn-ownership.js';
import { checkFinalOnlyRouterDelivery } from '../../src/core/superagent/final-delivery-guard.js';
import { getBotBrand } from '../../src/bot-registry.js';
import {
  beginManagedTurnOriginPending,
  noteManagedTurnPublication,
  settleManagedTurnOriginPending,
} from '../../src/core/managed-turn-epoch.js';

/** Partial bot-registry mocks can omit getBotBrand; accessing the missing mock
 * export throws even under typeof, so resolve it defensively. */
function resolveHarnessBotBrand(): (larkAppId: string | undefined) => string {
  try {
    if (typeof getBotBrand === 'function') return getBotBrand;
  } catch {
    // Missing mock export — inert default for sliced worker-pool closures.
  }
  return () => 'feishu';
}

/** deliverFinalOutput's protected final gate reads `config.session.dataDir` and
 * constructs ProtectedResultStore. Sliced closures do not load module imports,
 * so give the harness a real empty data dir: with no protection index every
 * protected lookup resolves to undefined, leaving existing fixtures unchanged.
 * Created lazily — module import can run before the fenced tmp dir exists. */
let harnessDataDir: string | undefined;
function getHarnessDataDir(): string {
  if (!harnessDataDir) harnessDataDir = mkdtempSync(join(tmpdir(), 'worker-pool-harness-protected-'));
  return harnessDataDir;
}
import {
  cancelAntigravityRotationReplay,
  clearInFlightAntigravityRotation,
  formatAntigravityCooldown,
  tryAntigravityQuotaAutoRotate,
} from '../../src/core/antigravity-rotation.js';
import {
  inspectAntigravityAccounts,
  maskAntigravityEmail,
  rotateAntigravityAccountOnQuotaLimit,
} from '../../src/services/antigravity-accounts.js';
import { isAntigravityBackgroundReply, isAntigravityOrdinaryProgress, shouldEmitAntigravityBackgroundReply } from '../../src/services/antigravity-background-reply.js';
import { sessionPromptInjection } from '../../src/core/prompt-injection.js';
import { effectiveReplyDelivery } from '../../src/core/reply-delivery.js';
import { ANTIGRAVITY_PROVIDER_DEDUP_MS, antigravityBackgroundDeliveryPath, beginAntigravityBackgroundDelivery, completeAntigravityBackgroundDelivery, handoffAntigravityBackgroundDelivery, readAntigravityBackgroundDelivery, skipAntigravityBackgroundDelivery } from '../../src/services/antigravity-background-delivery.js';
import { bridgePostText } from '../../src/services/bridge-fallback-gate.js';

/** Untracked handler fixtures still have the daemon's empty delivery registry.
 * Resolve settlement through production functions so fixtures exercise its
 * identity checks rather than substituting a no-op completion callback. */

/** Module-level weak-state containers owned by worker-pool.ts. Source-sliced
 * closures cannot see the module scope, so each fixture scope gets fresh
 * instances (mirroring the `workerCommittedTurnIds` seeding below). */
const WORKER_POOL_WEAK_CONTAINERS: Record<string, () => WeakMap<object, any> | WeakSet<object>> = {
  workersWithLiveWorkingStatus: () => new WeakMap(),
  visibleStreamingCardStatus: () => new WeakMap(),
  pendingStreamingCardPatchVisibleStatus: () => new WeakMap(),
  inFlightStreamingCardPatchVisibleStatus: () => new WeakMap(),
  completedTerminalTurns: () => new WeakMap(),
  postTerminalDirectSubmitSessions: () => new WeakSet(),
  supersededLiveTurnKeys: () => new WeakMap(),
  turnDispatchAttemptHighWaterTransitions: () => new WeakMap(),
  // Streaming-card idempotent-uuid module-scope state (worker-pool.ts). Sliced
  // lifecycle closures such as clearWorkerRuntimeProvenance reach these.
  activeReadyFallbackPosts: () => new WeakMap(),
  dedupReconcileRetryTimers: () => new WeakMap(),
  // PR #4408 capacity observation seam: observeCapacity reads the owner-receipt
  // WeakMap before its token early-return; sliced IPC clauses in master card
  // tests have no capacity token, so a fresh empty map makes the real closure
  // resolve and no-op instead of throwing ReferenceError.
  executionCapacityOwnerReceipts: () => new WeakMap<object, any>(),
  // isWorkerReadyForSuspend (PR #5377) consults the module-private retirement
  // set when re-verifying an uncertain suspend; sliced closures erase module
  // scope, so each fixture gets a fresh empty set (no worker is retiring).
  lifecycleRetiringWorkers: () => new WeakMap<object, any>(),
  latestWorkerRestartEpisodes: () => new WeakMap<object, number>(),
  // Progress ordering helpers use per-session WeakMaps in worker-pool.ts. Keep
  // epochs isolated to each sliced fixture while executing the real functions.
  progressDeliveryStates: () => new WeakMap<object, any>(),
  progressDeliveryTerminals: () => new WeakMap<object, any>(),
  // Startup-failure notice reset map (sandbox guidance PR): requestSessionRestart
  // writes through it inside the sliced restart closure; fixtures do not model
  // setupWorkerHandlers registration, so a fresh empty map makes the optional
  // reset a no-op instead of a ReferenceError.
  parkedWorkerStartupNoticeReset: () => new WeakMap<object, any>(),
};

export function resolvePoolDependency(scope: Record<string, any>, key: string | symbol): unknown {
  if (key in scope) return scope[key as string];
  if (key === 'beginDelivery') return beginDelivery;
  if (key === 'observeDelivery') return observeDelivery;
  if (key === 'deliveryRows') return deliveryRows;
  if (key === 'latestDeliveryMatches') return latestDeliveryMatches;
  if (key === 'messageDeliveryCliSupported') return messageDeliveryCliSupported;
  if (key === 'pendingCancellation') return pendingCancellation;
  if (key === 'deliveryAttemptCurrent') return deliveryAttemptCurrent;
  if (key === 'noteDeliveryAdmissionAttempt') return noteDeliveryAdmissionAttempt;
  if (key === 'rollbackDeliveryAdmissionAttempt') return rollbackDeliveryAdmissionAttempt;
  if (key === 'confirmDeliveryAdmission') return confirmDeliveryAdmission;
  if (key === 'recordTurnDeliverySink') return recordTurnDeliverySink;
  if (key === 'snapshotTurnDeliverySink') return snapshotTurnDeliverySink;
  if (key === 'restoreTurnDeliverySink') return restoreTurnDeliverySink;
  if (key === 'syncTurnDeliverySinkFromLedger') return syncTurnDeliverySinkFromLedger;
  // isWorkerReadyForSuspend (PR #5377) reads the restart coordinator fence;
  // scopes that do not model a restart have none in flight.
  if (key === 'isSessionRestartInFlight') return () => false;
  if (typeof key === 'string' && key in WORKER_POOL_WEAK_CONTAINERS) {
    return scope[key] ??= WORKER_POOL_WEAK_CONTAINERS[key]();
  }
  if (key === 'hasInternalTaskWorkerSession') return hasInternalTaskWorkerSession;
  if (key === 'recordInternalWorkerOutputException') return recordInternalWorkerOutputException;
  if (key === 'internalTaskWorkerBotConfig') return scope[key] ??= loadWorkerPoolFunction('internalTaskWorkerBotConfig', scope);
  if (key === 'internalTaskWorkerInitFlags') return scope[key] ??= loadWorkerPoolFunction('internalTaskWorkerInitFlags', scope);
  // PR #5814: isNativeWakeDirectSubmit is a top-level worker-pool helper called
  // inside the sliced handleWorkerMessage closure. Source slicing erases the
  // module binding, so wire the real pure predicate or the with(scope) Proxy
  // resolves it to undefined (bun shard + direct vitest harness both throw).
  if (key === 'isNativeWakeDirectSubmit') return scope[key] ??= loadWorkerPoolFunction('isNativeWakeDirectSubmit', scope);
  // PR #5828: ordinaryTurnRecoveryEligible/secret injection now use the
  // identity-aware predicate; source slicing erases the lark-tool-binding import,
  // so wire the real pure predicate or the Proxy resolves it to undefined.
  if (key === 'larkToolIdentityEnabled') return larkToolIdentityEnabled;
  if (key === 'InternalParentWaitStore') return InternalParentWaitStore;
  if (key === 'randomUUID') return randomUUID;
  if (key === 'isDutyTurn') return isDutyTurn;
  if (key === 'dutyStreamingCardSuppressed') return dutyStreamingCardSuppressed;
  if (key === 'recordLateGuidanceFinal') return recordLateGuidanceFinal;
  if (key === 'recordLateGuidanceFailure') return recordLateGuidanceFailure;
  if (key === 'recordGuidanceSteerSuccessor') return recordGuidanceSteerSuccessor;
  if (key === 'recordSteeredGuidanceFinal') return recordSteeredGuidanceFinal;
  if (key === 'recordSteeredGuidanceFailure') return recordSteeredGuidanceFailure;
  if (key === 'traexRuntimeDeferredNotice') return scope[key] ??= new Map();
  if (key === 'getDaemonBootId') return scope[key] ??= () => 'worker-pool-test-boot';
  if (key === 'controllerForSession') return controllerForSession;
  if (key === 'recordSubstituteRouteReply') return recordSubstituteRouteReply;
  // Unattended bot-to-bot round accounting called beside recordSubstituteRouteReply
  // inside sliced settlement/recovery/delivery closures; wire both the real
  // module-local wrappers and their store helpers so fixtures execute production
  // round tracking against their isolated dataDir (no-op when no DB exists).
  if (key === 'recordBotRoundEffectiveReplyIfTracked') return recordBotRoundEffectiveReplyIfTracked;
  if (key === 'releaseBotRoundAdmittedTurnIfTracked') return releaseBotRoundAdmittedTurnIfTracked;
  if (key === 'botRoundBucketDrainHandler') return scope[key];
  if (key === 'recordBotRoundEffectiveReply') {
    return scope[key] ??= loadWorkerPoolFunction('recordBotRoundEffectiveReply', scope);
  }
  if (key === 'releaseBotRoundAdmittedTurn') {
    return scope[key] ??= loadWorkerPoolFunction('releaseBotRoundAdmittedTurn', scope);
  }
  if (key === 'releaseClosedSessionBotRoundTurns') {
    return scope[key] ??= loadWorkerPoolFunction('releaseClosedSessionBotRoundTurns', scope);
  }
  if (key === 'collectBotRoundActiveTurnIds') return collectBotRoundActiveTurnIds;
  if (key === 'botRoundTopicKey') return botRoundTopicKey;
  if (key === 'hasProvenHandoffActor') return hasProvenHandoffActor;
  if (key === 'resolveFinalOutputHandoffActor') return resolveFinalOutputHandoffActor;
  // Do NOT statically import `evaluateBotTalk` (or `bot-round-recovery.ts`) from
  // `event-dispatcher.ts` here: that pulls `worker-pool.ts` and `verify-permissions.ts`
  // into every sliced test file and breaks partial `vi.mock()` suites. Callers that
  // exercise bot-actor permission checks inject `evaluateBotTalk` in `scope` (matching
  // `evaluateTalk` and `canTalk`).
  // PR #5546 owner-identity final delivery: sliced deliverFinalOutput erases the
  // module imports, so wire the real decision/transport/error bindings. Fixtures
  // without substituteOwnerSession resolve to not_requested and never send.
  if (key === 'substituteOwnerDeliveryDecision') return substituteOwnerDeliveryDecision;
  if (key === 'sendSubstituteOwnerFinal') return sendSubstituteOwnerFinal;
  if (key === 'SubstituteOwnerSendError') return SubstituteOwnerSendError;
  if (key === 'activeSessionKey') return activeSessionKey;
  if (key === 'parseScheduledTurnId') return parseScheduledTurnId;
  if (key === 'scheduledSessionRun') return scheduledSessionRun;
  // PR #5164: managedAuxUiSuppressedFor consults the result-route seam; sliced
  // closures erase the import, so wire the real binding (no route → undefined).
  if (key === 'scheduledResultDeliveryForTurn') return scheduledResultDeliveryForTurn;
  if (key === 'runtimeStartRefusal') return runtimeStartRefusal;
  if (key === 'cotMessageFinishStatus') return cotMessageFinishStatus;
  if (key === 'hasCotMessageForTurn') return () => false;
  if (key === 'resetStartingCardHealth') return resetStartingCardHealth;
  if (key === 'hasProtectedSessionMutationOwnership') return hasProtectedSessionMutationOwnership;
  // PR #7114: canSafelyReplaceIdleWorker (sliced via the install-change /
  // managed-ask reclaim closures) calls the shared background-activity helper;
  // source slicing erases the module import, so wire the real pure predicate.
  if (key === 'hasBackgroundActivity') return hasBackgroundActivity;
  if (key === 'protectedSessionMutationReasons') return protectedSessionMutationReasons;
  if (key === 'hasRecoverableActivationHead') return hasRecoverableActivationHead;
  if (key === 'isStructuredNoticeProtocolMessage') return isStructuredNoticeProtocolMessage;
  if (key === 'cancelAntigravityRotationReplay') return cancelAntigravityRotationReplay;
  if (key === 'clearInFlightAntigravityRotation') return clearInFlightAntigravityRotation;
  if (key === 'formatAntigravityCooldown') return formatAntigravityCooldown;
  if (key === 'tryAntigravityQuotaAutoRotate') return tryAntigravityQuotaAutoRotate;
  if (key === 'inspectAntigravityAccounts') return inspectAntigravityAccounts;
  if (key === 'maskAntigravityEmail') return maskAntigravityEmail;
  if (key === 'rotateAntigravityAccountOnQuotaLimit') return rotateAntigravityAccountOnQuotaLimit;
  // PR #4203 的 absorbed_reply 分支用该谓词区分 Antigravity 后台进度；
  // 源切片闭包会抹掉模块导入，Proxy 回退 globalThis 会得到 undefined，
  // 这里接真实绑定（非 antigravity 夹具自然返回 false，走原历史回复路径）。
  if (key === 'isAntigravityBackgroundReply') return isAntigravityBackgroundReply;
  if (key === 'isAntigravityOrdinaryProgress') return isAntigravityOrdinaryProgress;
  if (key === 'shouldEmitAntigravityBackgroundReply') return shouldEmitAntigravityBackgroundReply;
  if (key === 'sessionPromptInjection') return sessionPromptInjection;
  if (key === 'effectiveReplyDelivery') return effectiveReplyDelivery;
  if (key === 'PROGRESS_ACTIVE_DELIVERY_STATE_MAX') return 256;
  if (key === 'progressDeliveryKey') return scope[key] ??= loadWorkerPoolClosure(key, scope);
  if (key === 'writeProgressDeliveryState'
    || key === 'beginProgressDelivery' || key === 'progressDeliveryIsCurrent' || key === 'terminateProgressDelivery') {
    return scope[key] ??= loadWorkerPoolFunction(key, scope);
  }
  if (key === 'normalizeReplyFooter') return normalizeReplyFooter;
  if (key === 'resolveReplyFooterPolicy') return resolveReplyFooterPolicy;
  if (key === 'replyFooterPresentation') return replyFooterPresentation;
  if (key === 'resolveNamedSessionTitle') return resolveNamedSessionTitle;
  if (key === 'privateReplyEnabled') return privateReplyEnabled;
  if (key === 'fallbackTurnId') return fallbackTurnId;
  if (key === 'isPersonalSubstituteTurn') return isPersonalSubstituteTurn;
  if (key === 'personalSubstituteOwnerDmTarget') return personalSubstituteOwnerDmTarget;
  if (key === 'footerSessionNameForTurn') return scope[key] ??= loadWorkerPoolFunction(key, scope);
  if (key === 'footerTurnLeavesChat' || key === 'footerContextSharingForTurn' || key === 'sessionContextSharing') {
    return scope[key] ??= loadWorkerPoolFunction(key, scope);
  }
  if (key === 'groupContextSharingStatus') return groupContextSharingStatus;
  if (key === 'auxiliaryReplyPresentation') return scope[key] ??= loadWorkerPoolFunction(key, scope);
  // PR #6230's card builders read the sending bot brand; sliced worker-pool
  // functions erase the bot-registry import. Use the test mock when the module
  // exports one and a feishu default otherwise.
  if (key === 'getBotBrand') {
    return resolveHarnessBotBrand();
  }
  if (key === 'deliverAntigravityBackgroundCarriers') return scope[key] ??= loadWorkerPoolFunction('deliverAntigravityBackgroundCarriers', scope);
  if (key === 'checkOutboundText') return checkOutboundText;
  if (key === 'OUTBOUND_CHECK_TRANSPORT') return OUTBOUND_CHECK_TRANSPORT;
  if (key === 'ANTIGRAVITY_PROVIDER_DEDUP_MS') return ANTIGRAVITY_PROVIDER_DEDUP_MS;
  if (key === 'handoffAntigravityBackgroundDelivery') return handoffAntigravityBackgroundDelivery;
  if (key === 'readAntigravityBackgroundDelivery') return readAntigravityBackgroundDelivery;
  if (key === 'antigravityBackgroundDeliveryPath') return antigravityBackgroundDeliveryPath;
  if (key === 'beginAntigravityBackgroundDelivery') return beginAntigravityBackgroundDelivery;
  if (key === 'completeAntigravityBackgroundDelivery') return completeAntigravityBackgroundDelivery;
  if (key === 'skipAntigravityBackgroundDelivery') return skipAntigravityBackgroundDelivery;
  if (key === 'bridgePostText') return bridgePostText;
  if (key === 'sessionAnchorId') return sessionAnchorId;
  if (key === 'isCodexAppCliId') return isCodexAppCliId;
  if (key === 'codexAppRootCanReceiveSteer') return codexAppRootCanReceiveSteer;
  if (key === 'codexAppSteerFields') return codexAppSteerFields;
  if (key === 'isProviderRecoveryCli') return isProviderRecoveryCli;
  // R7 #5/#4: eligibility's capability guard and the running-owner attach
  // preserve branch erase module imports/bindings under source slicing; wire the
  // real pure capability predicate and registry armed check.
  if (key === 'hasStructuredBridgeTurnTerminal') return hasStructuredBridgeTurnTerminal;
  if (key === 'ordinaryTurnRecoveryArmed') return ordinaryTurnRecoveryArmed;
  if (key === 'sessionCardSandboxMode') return sessionCardSandboxMode;
  if (key === 'fileSandboxOnlyMode') return fileSandboxOnlyMode;
  if (key === 'withoutReplySecrets') return withoutReplySecrets;
  // The absorbed_reply success path retires a card commentary note once the
  // same text is delivered standalone. Source-sliced delivery harnesses use
  // minimal ds fixtures without commentary state; no-op the helper here (the
  // real removal is covered through the full handler in recall-frozen-cards).
  if (key === 'discardPublicCommentaryText') return () => false;
  if (key === 'executionObserverSupported') return executionObserverSupported;
  if (key === 'contractTerminalStatus') return contractTerminalStatus;
  if (key === 'sameExecution') return sameExecution;
  if (key === 'noteManagedTurnPublication') return noteManagedTurnPublication;
  if (key === 'beginManagedTurnOriginPending') return beginManagedTurnOriginPending;
  if (key === 'settleManagedTurnOriginPending') return settleManagedTurnOriginPending;
  if (key === 'sameRuntime') return sameRuntime;
  if (key === 'decideCodexAppSettlementActivationToken') return decideCodexAppSettlementActivationToken;
  if (key === 'isOrdinaryImExecutionConsumed') return isOrdinaryImExecutionConsumed;
  if (typeof key === 'string' && [
    'ownsCodexAppSettlementActivation',
    'matchCodexAppSettlementActivationToken',
    'settleCodexAppQueuedActivationIfMatched',
  ].includes(key)) {
    return scope[key] ??= loadWorkerPoolClosure(key, scope);
  }
  if (key === 'hasConfirmedNativeGrokEffort') return hasConfirmedNativeGrokEffort;
  if (key === 'noteExplicitEffortPreferenceEdit') return noteExplicitEffortPreferenceEdit;
  if (key === 'assertSessionLaunchModelChoiceAllowed') return assertSessionLaunchModelChoiceAllowed;
  if (key === 'respawnGateway' || key === 'parkedModelPatch') {
    return scope[key] ??= loadWorkerPoolFunction(key, scope);
  }
  if (key === 'applyRespawnConfigPatch') return applyRespawnConfigPatch;
  if (key === 'blocksAdoptRestart') return blocksAdoptRestart;
  if (key === 'isExternalTerminalAdoptSession') return isExternalTerminalAdoptSession;
  if (key === 'isRestartableSharedClient') return isRestartableSharedClient;
  if (key === 'isRemoteBackendSession') return isRemoteBackendSession;
  if (key === 'isPreRestartExit' || key === 'noteWorkerRestartEpisode') {
    return scope[key] ??= loadWorkerPoolFunction(key, scope);
  }
  if (key === 'traexHomeFromSpawn') return traexHomeFromSpawn;
  if (key === 'isAdoptedActiveSession' || key === 'isTraexActiveSession') {
    return scope[key] ??= loadWorkerPoolFunction(key, scope);
  }
  // PR #4740: sessionAgentConfig/latestPinEffortForRespawn call the Qoder
  // intent resolver; sliced worker-pool functions lose the import, so provide
  // the real binding for harness scopes (terminal-effort-writeback cold launch).
  if (key === 'resolveQoderEffortIntent') return resolveQoderEffortIntent;
  // The local_process_attestation clause shares the card launch-model resolver
  // (PR #4784); sliced pool closures erase the module import, so provide the
  // real pure binding through the dependency proxy.
  if (key === 'resolveStaleWindowLaunchModel') return resolveStaleWindowLaunchModel;
  if (key === 'resolveNextForkLaunchFacts') return resolveNextForkLaunchFacts;
  if (key === 'cliModelMayKeepReasoningEffort') return cliModelMayKeepReasoningEffort;
  if (key === 'config') return { terminalEffortWriteback: false, session: { dataDir: getHarnessDataDir() } };
  // finalOnly 发送前守卫被 deliverFinalOutput / output-control 切片引用；源切片
  // 抹掉模块导入，接真实绑定。夹具 dataDir 为空（无 superagent.sqlite）且普通
  // turnId 不带 sa-relay 前缀时立即放行，不改变既有夹具行为。
  if (key === 'checkFinalOnlyRouterDelivery') return checkFinalOnlyRouterDelivery;
  if (key === 'nativeFinalPublicationContent') return nativeFinalPublicationContent;
  if (key === 'ProtectedResultStore') return ProtectedResultStore;
  if (key === 'LarkOutboundCancelledError') return LarkOutboundCancelledError;
  if (key === 'isLarkOutboundCancelledError') return isLarkOutboundCancelledError;
  // #5563: the plugin_result_delivery slice computes host readProtection via
  // these policy helpers; source slicing erases the module import, so wire the
  // real bindings instead of falling back to globalThis (undefined call hung
  // the upload-intervention harness until its timeout).
  if (key === 'protectedResultEgressPolicy') return protectedResultEgressPolicy;
  if (key === 'protectedResultReadPolicy') return protectedResultReadPolicy;
  if (key === 'scheduledSessionRunWithEvidence') return scheduledSessionRunWithEvidence;
  if (key === 'settleScheduledSessionRun') return settleScheduledSessionRun;
  if (key === 'findScheduleRunTrigger') return findScheduleRunTrigger;
  if (key === 'hasPendingSessionTurns') return hasPendingSessionTurns;
  // worker-pool's sliced suspend/close closures call the opt-in preview-card
  // session-close hook; the slice runs with module imports erased, so wire the
  // real function here instead of letting the Proxy fall back to globalThis.
  if (key === 'notifySessionClose') return notifySessionClose;
  // sendOrdinaryImDeliveryAttempt calls the recovery handoff after every send;
  // source-sliced closures erase module imports, so resolve the real binding.
  if (key === 'acceptQueuedRecoveryReplyCardHandoff') return acceptQueuedRecoveryReplyCardHandoff;
  // sendWorkerSessionInput/requestCodexTurnControl cancel an uncommitted quota
  // fallback switch; source-sliced closures erase the import, so wire the real
  // binding (it no-ops on fixtures without an in-flight switch).
  if (key === 'cancelQuotaFallbackChainSwitch') return cancelQuotaFallbackChainSwitch;
  if (key === 'pendingOrdinaryImDeliveries') return scope.pendingOrdinaryImDeliveries ??= new Map();
  if (key === 'primarySuspendPendingByBot') return scope.primarySuspendPendingByBot ??= new Map();
  if (key === 'workerCommittedTurnIds') return scope.workerCommittedTurnIds ??= new WeakMap();
  // PR #4408 capacity observation queue (module-scope Map in worker-pool.ts).
  if (key === 'executionCapacityObservations') return scope.executionCapacityObservations ??= new Map();
  if (key === 'executionCapacityPendingObservers') return scope.executionCapacityPendingObservers ??= new Map();
  // PR #4650 R19 untouched-restart readiness snapshots (module-scope Map in
  // worker-pool.ts); sliced requestSessionRestart references it, so the AST
  // closure needs a fresh per-scope Map instead of a globalThis miss.
  if (key === 'untouchedRestartReadiness') return scope.untouchedRestartReadiness ??= new Map();
  // Confirmed-home restart receipts use the same per-attempt lifecycle.
  if (key === 'pendingRestartTraeHome') return scope.pendingRestartTraeHome ??= new Map();
  if (key === 'collectSessionTurnGarbage') return () => {};
  // Qoder startup-mode durability is a session-store side effect of the real
  // fork/restart closures; sliced harnesses exercise admission/contract
  // boundaries, so no-op the state machine here (the helpers are covered
  // directly in restart-qoder-mode-carrier.test.ts).
  if (key === 'commitAdoptedQoderStartupMode') return () => {};
  if (key === 'confirmAdoptedQoderStartupMode') return () => {};
  if (key === 'stageQoderStartupModeIntent') return () => {};
  if (key === 'discardQoderStartupModeIntent') return () => {};
  if (key === 'stageParkedQoderLaunchIntent') return () => {};
  // The parked-patch commit mirrors initConfig + the durable stamp; sliced
  // harnesses exercise admission/contract boundaries, so no-op it here (the
  // carrier helpers are covered directly in restart-qoder-mode-carrier.test.ts).
  if (key === 'adoptParkedQoderLaunchPatch') return () => {};
  // The sliced legacy message handler fans presentation-only waiting updates
  // (Dashboard patch + card repaint) through these helpers. Slice harnesses
  // exercise contract/admission boundaries; the fan-out itself is covered by
  // test/background-wait-card.test.ts against the real handler.
  if (key === 'sessionWaiting') return () => undefined;
  if (key === 'publishWaitingStateChange') return () => {};
  if (key === 'publishWaitingPatch') return () => {};
  // Direct-submit recovery IDs are exercised against the full worker-pool
  // handler in rate-limit-notify. Unrelated source slices use a miss rather
  // than materializing a partial module-local recovery ledger.
  if (key === 'noteDirectInputSubmission') return () => false;
  if (key === 'noteNextStepDirectSubmit') return noteNextStepDirectSubmit;
  // #4450 auto-title poller / title-patch seams for sliced worker-pool handlers.
  if (key === 'cliAutoTitlePoller') return scope[key] ??= { trigger: () => {}, dispose: () => {} };
  if (key === 'scheduleStreamingCardTitlePatch') return scope[key] ??= () => false;
  if (typeof key === 'string' && ['canForkRegisteredSession', 'ownsCodexAppFinalDelivery', 'completeWorkerOrdinaryImDelivery',
    'guardRecoveredImOutput', 'recoveryOutputId', 'recoveryTurnIsCurrent',
    'clearOrdinaryImDelivery', 'recordWorkerCommittedTurn', 'workerCommitKey', 'speculateStatuslineLaunchGen',
    'recordLaunchModel', 'assistantLiveInputAdmission', 'assistantTransferInputDeliveryAllowed',
    'releaseHeldCotMessage', 'isReplayOfHeldCotTerminal', 'isSynthesizedBackgroundTurnId', 'finalizeOrHoldCotMessage',
    'acceptedInputTurnKey', 'currentTurnDispatchAttempt', 'hasOpenCurrentTurnExecution', 'isSupersededLiveTurn',
    'isTerminalTypedTurnId', 'sessionHasLiveTurn', 'sessionHasLiveWorkAfterTerminal', 'backgroundOnlyTerminalBoundary',
    'backgroundOnlyPatch', 'syncBackgroundOnlyProjection', 'turnDispatchAttemptHighWaterTransition',
    'hasUnsettledAcceptedInput',
    'requiredReplyCotHoldKey', 'settleRequiredReplyBackground', 'settleRequiredReplyCotMessage', 'finalOutputPolicyTurnId',
    'failRequiredReplyCotHolds', 'clearWorkerRuntimeProvenance', 'clearDedupReconcileRetryTimer',
    'hasInstallChangeMutationOwnership', 'hasInstallChangeSuspendGuard', 'replacementStartReadiness',
    'canSafelyReplaceIdleWorker', 'isWorkerReadyForSuspend',
    'scheduledRunForWorker', 'scheduledRunsForWorker', 'scheduledRunTriggerForWorker', 'settleScheduledRunBinding', 'observeCapacity', 'flushCapacityObservations', 'rejectDutyWaiter',
    'publishExecutionCapacityProjection',
    // PR #4884: the cli_session_id / worker-reset / fresh-spawn clauses call this
    // module-local lifecycle clearer; sliced legacy handlers erase the module
    // scope, so resolve the real extracted function (its dashboardEventBus
    // publish is best-effort wrapped and resolves through the same proxy).
    'clearQoderLiveMetadata',
    // PR #5766: admission watermark is recorded at the physical send boundary;
    // sliced send closures reference these locals, so resolve the real slices.
    'deliveryAttemptCliSupported', 'noteDispatchedDeliveryAttempt', 'sessionCliId',
    'antigravityStructuredTerminalAvailable'].includes(key)) {
    return scope[key] ??= loadWorkerPoolFunction(key, scope);
  }
  return (globalThis as any)[key];
}

// ---------------------------------------------------------------------------
// Source-slice parse cache.
//
// Every loader call used to re-read and re-parse the same 2.2 MB / ~45k-line
// src/core/worker-pool.ts with ts.createSourceFile (measured ~310ms per parse
// on an idle 64-core host, several times that under the loaded self-hosted CI
// pool). One test case triggers dozens of loads: the message-handler harness
// extracts its own SourceFile plus ~12 dependency closures per call, and
// resolvePoolDependency lazily loads more slices while the extracted body
// executes. That parse storm pushed cases in test/unified-native-cot.test.ts
// past their explicit 10s budget on bun-test shards (the isolated file process
// took ~300s, with most cases costing 5–10s).
//
// The real source file is immutable for a normal test process — the one test
// that "writes" worker-pool.ts does so through memfs and seeds the identical
// captured content — so the parsed SourceFile, the compiled slices
// (source-slices.ts, shared across the processes of one run) and the wrapper
// factories are safe to share. Each load still builds a fresh scope Proxy and
// invokes the cached factory, so the extracted closure is a fresh per-scope
// function and fixture isolation is unchanged.
// ---------------------------------------------------------------------------
const WORKER_POOL_SOURCE_PATH = fileURLToPath(
  new URL('../../src/core/worker-pool.ts', import.meta.url),
);
const workerPoolFunctionFactories = new Map<string, (scope: Record<string, any>) => any>();
const workerPoolClosureFactories = new Map<string, (scope: Record<string, any>) => any>();

/** Compiled JavaScript for a slice of worker-pool.ts; `key` identifies the slice. */
export function workerPoolSlice(key: string, compile: (source: ts.SourceFile) => string): string {
  return compiledSlice(WORKER_POOL_SOURCE_PATH, key, module => compile(module.ast));
}

function createPoolScopeProxy(scope: Record<string, any>): Record<string, any> {
  return new Proxy(scope, {
    has: (_target, key) => key !== Symbol.unscopables,
    get: (target, key) => resolvePoolDependency(target, key),
    set: (target, key, value) => { target[key as string] = value; return true; },
  });
}

function getPoolFunctionFactory(name: string): (scope: Record<string, any>) => any {
  let factory = workerPoolFunctionFactories.get(name);
  if (!factory) {
    const compiled = workerPoolSlice(`function:${name}`, source => {
      const ts = typescript();
      const declaration = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
      if (!declaration) throw new Error(`Missing pool function: ${name}`);
      return ts.transpileModule(declaration.getText(source).replace(/^export\s+/, ''), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
      }).outputText;
    });
    factory = new Function('scope', `with (scope) { ${compiled}; return ${name}; }`) as (
      scope: Record<string, any>,
    ) => any;
    workerPoolFunctionFactories.set(name, factory);
  }
  return factory;
}

export function loadWorkerPoolFunction<T extends (...args: any[]) => any>(
  name: string, scope: Record<string, any>,
): T {
  return getPoolFunctionFactory(name)(createPoolScopeProxy(scope)) as T;
}

/** Transitional seam for a production handler closure while its host lifetime
 * still belongs to setupWorkerHandlers. Execute its body, not source assertions. */
export function loadWorkerPoolClosure<T extends (...args: any[]) => any>(name: string, scope: Record<string, any>): T {
  let factory = workerPoolClosureFactories.get(name);
  if (!factory) {
    const compiled = workerPoolSlice(`closure:${name}`, source => {
      const ts = typescript();
      let declaration: ts.VariableDeclaration | undefined;
      const visit = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) declaration = node;
        ts.forEachChild(node, visit);
      };
      visit(source);
      if (!declaration) throw new Error(`Missing pool closure: ${name}`);
      return ts.transpileModule(`const ${declaration.getText(source)};`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
      }).outputText;
    });
    factory = new Function('scope', `with (scope) { ${compiled}; return ${name}; }`) as (
      scope: Record<string, any>,
    ) => any;
    workerPoolClosureFactories.set(name, factory);
  }
  return factory(createPoolScopeProxy(scope)) as T;
}
