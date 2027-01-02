import type ts from 'typescript';
import { isAbsolute } from 'node:path';
import { scheduledSessionRun, settleScheduledSessionRun } from '../../src/core/scheduled-send.js';
import { parseScheduledTurnId } from '../../src/core/scheduled-turn-provenance.js';
import { clearWebhookToolCredential, forgetWebhookGitPreDispatchProcesses } from '../../src/core/webhook-tool-credential.js';
import { loadWorkerPoolFunction, workerPoolSlice } from './worker-pool-function-harness.js';
import { typescript } from './source-slices.js';
import { checkOutboundText } from '../../src/core/outbound-check.js';
import { readHistoricalSink, interruptSupersededTurnReplyCard } from '../../src/core/turn-reply-card.js';
import { isSupersededByNewerInputFailure } from '../../src/services/turn-failure-notice.js';
import {
  codexAppSupersededHeadMatchesSuccessor,
  frozenReplyTargetForTurnOrigin,
  hasSupersededSameConversationFollowUpWithStores,
  isSupersededFinalDeliveryEligible,
  turnHasOwnDurableFinal,
} from '../../src/core/superseded-turn-origin.js';
import { hasCompletedTurn, latestTurnOutcomeStatus } from '../../src/core/turn-outcome.js';
import { dutyStreamingCardSuppressed, isDutyTurn } from '../../src/utils/duty-turn.js';
import { finalDeliveryEvidence, settleSilentRecheck, silentRecheckSourceState, unresolvedFinalDeliveryEvidence } from '../../src/core/silent-recheck-state.js';
import { recordLateGuidanceFailure, recordLateGuidanceFinal } from '../../src/services/private-guidance.js';
import { isBotTaskProgressEnabled, readRenderableSessionTaskProgress } from '../../src/core/task-progress-display.js';
import { boundLiveActivitySnapshot, boundThoughtHeading } from '../../src/services/task-progress-activity.js';
import { cotThinkingEnabled } from '../../src/im/lark/cot-message.js';
import { taskProgressDigest } from '../../src/services/session-task-progress.js';
import { resolveStaleWindowLaunchModel } from '../../src/core/card-runtime-identity.js';
import {
  externalAuthorizationTerminalReceiptKindFor,
  notifyExternalAuthorizationWaitCard,
  recordExternalAuthorizationWaitCard,
} from '../../src/core/external-authorization-wait-footer.js';
import { dashboardEventBus } from '../../src/core/dashboard-events.js';
import {
  boundQoderAvailableCommands,
  sanitizeQoderRuntimeMode,
} from '../../src/services/qoder-live-notifications.js';
import { rememberHostedTurnSource } from '../../src/core/hosted-turn-provenance.js';
import { sessionAnchorId } from '../../src/core/types.js';
import { rememberTurnNativeSessionId, rememberTurnNativeTurnId } from '../../src/core/turn-native-anchor.js';
import { shouldEmitAntigravityBackgroundReply } from '../../src/services/antigravity-background-reply.js';
import { sessionPromptInjection } from '../../src/core/prompt-injection.js';
import { effectiveReplyDelivery } from '../../src/core/reply-delivery.js';
import { getBotBrand } from '../../src/bot-registry.js';
import { nativeP2pAdmissionWrite } from '../../src/core/personal-substitute-native-p2p-admission.js';
import {
  beginManagedTurnOriginPending,
  noteManagedTurnPublication,
  settleManagedTurnOriginPending,
} from '../../src/core/managed-turn-epoch.js';

/**
 * Partial `vi.mock('../src/bot-registry.js')` factories omit getBotBrand;
 * accessing the missing ESM mock export throws even under `typeof`, so read
 * it inside try/catch and fall back to the default Feishu brand.
 */
function resolveHarnessBotBrand(): (larkAppId: string | undefined) => string {
  try {
    if (typeof getBotBrand === 'function') return getBotBrand;
  } catch {
    // Missing mock export — inert default keeps sliced clauses executable.
  }
  return () => 'feishu';
}
import {
  confirmDeliveryAdmission,
  deliveryAttemptCurrent,
  noteDeliveryAdmissionAttempt,
  observeDelivery,
  rollbackDeliveryAdmissionAttempt,
} from '../../src/core/message-delivery.js';

// Execute the pool's actual IPC branches without starting a daemon/fleet.
// Compiled wrapper factories are cached by their generated clause code (see
// worker-pool-function-harness.ts for the parse-cache rationale).
const messageHandlerFactories = new Map<string, (scope: Record<string, unknown>) => any>();

export function loadWorkerPoolMessageHandlers(names: string[], scope: Record<string, unknown>, asynchronous = false) {
  if (!('config' in scope)) scope.config = { terminalEffortWriteback: false };
  if (!('collectSessionTurnGarbage' in scope)) scope.collectSessionTurnGarbage = () => {};
  if (!('cb' in scope)) scope.cb = {};
  if (!('isAbsolute' in scope)) scope.isAbsolute = isAbsolute;
  // setupWorkerHandlers owns this per-worker controller. Unrelated sliced IPC
  // cases need a no-op default; tests asserting trigger timing inject a spy.
  if (!('cliAutoTitlePoller' in scope)) scope.cliAutoTitlePoller = { trigger: () => {}, dispose: () => {} };
  if (!('scheduleStreamingCardTitlePatch' in scope)) scope.scheduleStreamingCardTitlePatch = () => false;
  if (!('latestWorkerRestartEpisodes' in scope)) scope.latestWorkerRestartEpisodes = new WeakMap();
  if (!('isPreRestartExit' in scope)) scope.isPreRestartExit = loadWorkerPoolFunction('isPreRestartExit', scope);
  if (!('noteWorkerRestartEpisode' in scope)) scope.noteWorkerRestartEpisode = loadWorkerPoolFunction('noteWorkerRestartEpisode', scope);
  // The local_process_attestation clause shares the card launch-model resolver;
  // extracted clauses cannot see worker-pool's module imports, so wire the real
  // pure helper like the other src bindings below.
  if (!('resolveStaleWindowLaunchModel' in scope)) scope.resolveStaleWindowLaunchModel = resolveStaleWindowLaunchModel;
  // The absorbed_reply background-delivery identity keys on the same anchor the
  // worker received at init; sliced clauses cannot see worker-pool's import.
  if (!('sessionAnchorId' in scope)) scope.sessionAnchorId = sessionAnchorId;
  if (!('rememberTurnNativeTurnId' in scope)) scope.rememberTurnNativeTurnId = rememberTurnNativeTurnId;
  if (!('rememberTurnNativeSessionId' in scope)) scope.rememberTurnNativeSessionId = rememberTurnNativeSessionId;
  if (!('shouldEmitAntigravityBackgroundReply' in scope)) scope.shouldEmitAntigravityBackgroundReply = shouldEmitAntigravityBackgroundReply;
  if (!('sessionPromptInjection' in scope)) scope.sessionPromptInjection = sessionPromptInjection;
  if (!('effectiveReplyDelivery' in scope)) scope.effectiveReplyDelivery = effectiveReplyDelivery;
  // Keep the external turn-id protocol local: importing the full recheck module
  // would pull its ledger/drain graph into suites that only partially mock it.
  if (!('silentRecheckTurnId' in scope)) scope.silentRecheckTurnId = (turnId: string) => `bmx-silent-recheck:${turnId}`;
  if (!('silentRecheckSourceState' in scope)) scope.silentRecheckSourceState = silentRecheckSourceState;
  if (!('finalDeliveryEvidence' in scope)) scope.finalDeliveryEvidence = finalDeliveryEvidence;
  if (!('unresolvedFinalDeliveryEvidence' in scope)) scope.unresolvedFinalDeliveryEvidence = unresolvedFinalDeliveryEvidence;
  if (!('settleSilentRecheck' in scope)) scope.settleSilentRecheck = settleSilentRecheck;
  if (!('auxiliaryReplyPresentation' in scope)) scope.auxiliaryReplyPresentation = loadWorkerPoolFunction('auxiliaryReplyPresentation', scope);
  // Card/reply builders resolve the sending bot's Lark/Feishu platform brand via
  // getBotBrand (sidebar AppLink host). Sliced clauses cannot see the module
  // import; use the test mock when present and a feishu default otherwise.
  if (!('getBotBrand' in scope)) {
    scope.getBotBrand = resolveHarnessBotBrand();
  }
  if (!('deliverAntigravityBackgroundCarriers' in scope)) scope.deliverAntigravityBackgroundCarriers = loadWorkerPoolFunction('deliverAntigravityBackgroundCarriers', scope);
  if (!('checkOutboundText' in scope)) scope.checkOutboundText = checkOutboundText;
  // Background progress now reserves its worker-message epoch even without a
  // hook. Execute the real ordering helpers with this fixture's isolated maps.
  if (!('beginProgressDelivery' in scope)) scope.beginProgressDelivery = loadWorkerPoolFunction('beginProgressDelivery', scope);
  if (!('progressDeliveryIsCurrent' in scope)) scope.progressDeliveryIsCurrent = loadWorkerPoolFunction('progressDeliveryIsCurrent', scope);
  if (!('settleScheduledSessionRun' in scope)) scope.settleScheduledSessionRun = settleScheduledSessionRun;
  // The sliced branches run under a raw `with (scope)`: module-level imports in
  // worker-pool.ts are not in scope, so every free binding the branch references
  // must be injected here. Master's scheduled-run branches call these two.
  if (!('scheduledSessionRun' in scope)) scope.scheduledSessionRun = scheduledSessionRun;
  if (!('parseScheduledTurnId' in scope)) scope.parseScheduledTurnId = parseScheduledTurnId;
  // managed_turn_origin publishes the daemon-local successor epoch through this
  // module import; extracted clauses cannot see worker-pool's imports directly.
  if (!('noteManagedTurnPublication' in scope)) scope.noteManagedTurnPublication = noteManagedTurnPublication;
  if (!('beginManagedTurnOriginPending' in scope)) scope.beginManagedTurnOriginPending = beginManagedTurnOriginPending;
  if (!('settleManagedTurnOriginPending' in scope)) scope.settleManagedTurnOriginPending = settleManagedTurnOriginPending;
  // The turn_terminal branch revokes a webhook turn's per-turn credential and
  // its Git pre-dispatch anchors (PR #4055); these module imports are not in
  // the sliced branch's scope and must be injected like the other free bindings.
  if (!('clearWebhookToolCredential' in scope)) scope.clearWebhookToolCredential = clearWebhookToolCredential;
  if (!('forgetWebhookGitPreDispatchProcesses' in scope)) scope.forgetWebhookGitPreDispatchProcesses = forgetWebhookGitPreDispatchProcesses;
  // The turn_input_received/committed branches call setupWorkerHandlers'
  // closure-local flushVisibleCliLaunchNotices (PR #4171 launch-notice
  // delivery). Sliced clauses run outside that closure; reply-card fixtures
  // do not model launch notices, so an inert no-op keeps the receipt/commit
  // paths executable. The real flush is covered by the PR's lifecycle/integration
  // tests against the full handler.
  if (!('flushVisibleCliLaunchNotices' in scope)) scope.flushVisibleCliLaunchNotices = () => {};
  // The crash-parked input clause resets the startup-notice latch through this
  // module-level WeakMap; sliced message clauses cannot see it. An empty map
  // keeps the optional reset a no-op (the real reset is covered by the full
  // worker-pool integration test).
  if (!('parkedWorkerStartupNoticeReset' in scope)) scope.parkedWorkerStartupNoticeReset = new WeakMap();
  // The native_input_consumed clause checks sessionWaiting(ds) to decide
  // whether to run publishWaitingStateChange (when a live working-host
  // previous_turn wait just cleared) or the Dashboard-only publishWaitingPatch.
  // Sliced clauses run under a raw `with(scope)` and cannot see these
  // module-local/imported declarations; reply-card fixtures do not model the
  // waiting event bus, so inert no-ops keep the receipt path executable. The
  // real projection and card repaint are covered by session-waiting /
  // background-wait-card tests against the full handler.
  if (!('sessionWaiting' in scope)) scope.sessionWaiting = () => undefined;
  if (!('publishWaitingStateChange' in scope)) scope.publishWaitingStateChange = () => {};
  if (!('publishWaitingPatch' in scope)) scope.publishWaitingPatch = () => {};
  // The startup-failure clauses (claude_exit startup_failure / error /
  // pre-ready exit) append sandbox guidance through this module-local helper.
  // Sliced clauses run outside the module scope; these IPC fixtures exercise
  // their own branch logic, so keep the reason byte-identical. The real
  // guidance is covered by cli-startup-bwrap-sandbox-hint against the full
  // worker pool.
  if (!('withStartupSandboxGuidance' in scope)) {
    scope.withStartupSandboxGuidance = (
      _ds: unknown,
      _botCfg: unknown,
      reason: string,
    ) => reason;
  }
  // The startup-failure clauses pass the closure-local bot config as an
  // argument; sliced clauses cannot see it. The default guidance passthrough
  // ignores it, and tests exercising these clauses normally do not inject it.
  if (!('botCfg' in scope)) scope.botCfg = {};
  if (!('observeDelivery' in scope)) scope.observeDelivery = observeDelivery;
  if (!('deliveryAttemptCurrent' in scope)) scope.deliveryAttemptCurrent = deliveryAttemptCurrent;
  // The turn_input_rejected sliced branch rolls back the admission identity via
  // rollbackDeliveryAdmissionAttempt; the admission note is referenced by sliced
  // send boundaries. Both are module imports invisible to the raw `with(scope)`
  // clause, so wire the real implementations like deliveryAttemptCurrent.
  if (!('rollbackDeliveryAdmissionAttempt' in scope)) scope.rollbackDeliveryAdmissionAttempt = rollbackDeliveryAdmissionAttempt;
  if (!('noteDeliveryAdmissionAttempt' in scope)) scope.noteDeliveryAdmissionAttempt = noteDeliveryAdmissionAttempt;
  // turn_input_committed evaluates the native-P2P admission predicate; sliced
  // clauses cannot see worker-pool's import. Reply-card fixtures have no native
  // policy, so the real pure predicate returns undefined without writing state.
  if (!('nativeP2pAdmissionWrite' in scope)) scope.nativeP2pAdmissionWrite = nativeP2pAdmissionWrite;
  if (!('confirmDeliveryAdmission' in scope)) scope.confirmDeliveryAdmission = confirmDeliveryAdmission;
  // A completed turn_terminal clears the usage limit it was holding through
  // setupWorkerHandlers' closure-local clearUsageLimitOnCompletedTerminal
  // (#4501). Sliced clauses run outside that closure and these fixtures carry
  // no usage limit, so an inert no-op keeps the terminal path executable; the
  // real clear is covered by rate-limit-notify.test.ts against the full handler.
  if (!('clearUsageLimitOnCompletedTerminal' in scope)) scope.clearUsageLimitOnCompletedTerminal = () => {};
  // turn_terminal / explicit_reply_observed settle `botmux send --attention`
  // blockers through these. Sliced fixtures raise no blockers, so inert
  // defaults keep the paths executable; the real settlement is covered by
  // turn-terminal-receipt.test.ts against the full handler.
  if (!('isTurnBlocked' in scope)) scope.isTurnBlocked = () => false;
  if (!('noteExplicitTaskReceipt' in scope)) scope.noteExplicitTaskReceipt = () => {};
  if (!('clearResolvedTurnAttention' in scope)) scope.clearResolvedTurnAttention = () => {};
  // PR #4750's terminal .then also clears an older attempt's live hand when a
  // newer retry delivered. Sliced fixtures carry no agentAttention and the
  // extracted clause cannot see this module-local declaration; an inert no-op
  // keeps the reaction chain executable. The real supersession is covered by
  // turn-terminal-receipt.test.ts against the full handler.
  if (!('clearSupersededAttemptAttention' in scope)) scope.clearSupersededAttemptAttention = () => {};
  // direct_submit_started / terminal_input record opaque submission IDs through
  // a module-local recovery ledger. Unrelated sliced fixtures use legacy no-ID
  // messages and carry no directInputSubmissions map; an inert miss preserves
  // that shape. Full-handler recovery behavior is covered in rate-limit-notify.
  if (!('noteDirectInputSubmission' in scope)) scope.noteDirectInputSubmission = () => false;
  if (!('settleScheduledRunBinding' in scope)) scope.settleScheduledRunBinding = loadWorkerPoolFunction('settleScheduledRunBinding', scope);
  if (!('scheduledRunTriggerForWorker' in scope)) scope.scheduledRunTriggerForWorker = loadWorkerPoolFunction('scheduledRunTriggerForWorker', scope);
  // PR #4050's turn_terminal branch clears Remote Runner timing via this local
  // worker-pool function; extracted IPC clauses run under a plain `with(scope)`
  // and cannot see module-scope declarations, so wire the real implementation.
  if (!('clearRemoteTurnTiming' in scope)) scope.clearRemoteTurnTiming = loadWorkerPoolFunction('clearRemoteTurnTiming', scope);
  if (!('observeCapacity' in scope)) scope.observeCapacity = loadWorkerPoolFunction('observeCapacity', scope);
  // The shared activation ACK records the caller's accepting generation. The
  // sliced clause has no setupWorkerHandlers closure, so recover that exact
  // fixture generation from ds unless the test supplies it explicitly.
  if (!('workerGeneration' in scope)) {
    scope.workerGeneration = (scope.ds as { workerGeneration?: number } | undefined)?.workerGeneration ?? 0;
  }
  // PR #5462's screen/terminal/final clauses evaluate activity stamping, the
  // input-pending probe, policy lookup and exact-ledger verification eagerly,
  // and call the outcome/final-delivery capacity writers inside the
  // observeCapacity callback. Sliced clauses run under a raw `with(scope)` and
  // cannot see those module/import bindings. Reply-card fixtures model no
  // capacity receipt, so observeCapacity returns before invoking the callback;
  // inert defaults keep the clauses executable. The real capacity paths are
  // covered end-to-end by test/execution-capacity.test.ts via initWorkerPool.
  if (!('noteExecutionActivity' in scope)) scope.noteExecutionActivity = () => {};
  if (!('executionCapacityInputsPending' in scope)) scope.executionCapacityInputsPending = () => false;
  if (!('executionPolicyFor' in scope)) scope.executionPolicyFor = () => ({ releaseOnDeliveredFinal: false });
  if (!('readVerifiedFinalForCapacity' in scope)) scope.readVerifiedFinalForCapacity = () => undefined;
  if (!('settleExecutionCapacityTurnWithOutcome' in scope)) scope.settleExecutionCapacityTurnWithOutcome = () => ({ settled: false, released: false });
  if (!('observeExecutionCapacityFinalDelivery' in scope)) scope.observeExecutionCapacityFinalDelivery = () => false;
  if (!('syncBackgroundOnlyProjection' in scope)) {
    scope.syncBackgroundOnlyProjection = loadWorkerPoolFunction('syncBackgroundOnlyProjection', scope);
  }
  if (!('backgroundOnlyPatch' in scope)) scope.backgroundOnlyPatch = loadWorkerPoolFunction('backgroundOnlyPatch', scope);
  // The dashboard event bus defaults to the real singleton in the qoder live
  // metadata injection block below (the sliced active_runtime /
  // qoder_available_commands / clearQoderLiveMetadata branches publish SSE
  // patches through it). Callers that need a mock may still pass one in scope.
  // Required-reply terminal settlement crosses these module-level seams. Inject
  // the real extracted functions without importing worker-pool itself: that
  // would load the full daemon graph and conflict with isolated test mocks.
  if (!('INTERNAL_BRIDGE_FINAL_REJECTION' in scope)) scope.INTERNAL_BRIDGE_FINAL_REJECTION = 'output_internal_bridge_text';
  if (!('readHistoricalSink' in scope)) scope.readHistoricalSink = readHistoricalSink;
  if (!('isDutyTurn' in scope)) scope.isDutyTurn = isDutyTurn;
  if (!('dutyStreamingCardSuppressed' in scope)) scope.dutyStreamingCardSuppressed = dutyStreamingCardSuppressed;
  if (!('recordLateGuidanceFinal' in scope)) scope.recordLateGuidanceFinal = recordLateGuidanceFinal;
  if (!('recordLateGuidanceFailure' in scope)) scope.recordLateGuidanceFailure = recordLateGuidanceFailure;
  if (!('rejectDutyWaiter' in scope)) scope.rejectDutyWaiter = loadWorkerPoolFunction('rejectDutyWaiter', scope);
  if (!('SCHEDULED_WAIT_TURNS_MAX' in scope)) scope.SCHEDULED_WAIT_TURNS_MAX = 64;
  if (!('recordScheduledWaitTurn' in scope)) scope.recordScheduledWaitTurn = loadWorkerPoolFunction('recordScheduledWaitTurn', scope);
  if (!('getScheduledWaitTurn' in scope)) scope.getScheduledWaitTurn = loadWorkerPoolFunction('getScheduledWaitTurn', scope);
  if (!('hasAnyScheduledWaitTurns' in scope)) scope.hasAnyScheduledWaitTurns = loadWorkerPoolFunction('hasAnyScheduledWaitTurns', scope);
  if (!('deleteScheduledWaitTurn' in scope)) scope.deleteScheduledWaitTurn = loadWorkerPoolFunction('deleteScheduledWaitTurn', scope);
  if (!('requiredReplyDisplayDecision' in scope)) scope.requiredReplyDisplayDecision = loadWorkerPoolFunction('requiredReplyDisplayDecision', scope);
  if (!('settleCurrentTurnDisplay' in scope)) scope.settleCurrentTurnDisplay = loadWorkerPoolFunction('settleCurrentTurnDisplay', scope);
  if (!('settleHistoricalTurnDisplay' in scope)) scope.settleHistoricalTurnDisplay = loadWorkerPoolFunction('settleHistoricalTurnDisplay', scope);
  // The turn_terminal branch ends the card-command raw-input fence through this
  // worker-pool function; wire the real implementation like the bindings above.
  if (!('releaseRawInputFenceOnTerminal' in scope)) scope.releaseRawInputFenceOnTerminal = loadWorkerPoolFunction('releaseRawInputFenceOnTerminal', scope);
  // PR #4079's thinking_update branch repaints the streaming card when the
  // task-progress digest changes. Sliced clauses run under a plain
  // `with(scope)` and cannot see worker-pool's module imports, so wire the
  // real seams. The feature is default-off; fixtures without task-progress
  // config take the short-circuit and never call the aggregation.
  if (!('isBotTaskProgressEnabled' in scope)) scope.isBotTaskProgressEnabled = isBotTaskProgressEnabled;
  if (!('boundThoughtHeading' in scope)) scope.boundThoughtHeading = boundThoughtHeading;
  if (!('boundLiveActivitySnapshot' in scope)) scope.boundLiveActivitySnapshot = boundLiveActivitySnapshot;
  if (!('cotThinkingEnabled' in scope)) scope.cotThinkingEnabled = cotThinkingEnabled;
  if (!('managedAuxUiSuppressed' in scope)) scope.managedAuxUiSuppressed = () => false;
  if (!('refreshStreamingCardUsage' in scope)) scope.refreshStreamingCardUsage = () => {};
  if (!('readRenderableSessionTaskProgress' in scope)) scope.readRenderableSessionTaskProgress = readRenderableSessionTaskProgress;
  if (!('taskProgressDigest' in scope)) scope.taskProgressDigest = taskProgressDigest;
  // The turn_terminal clause calls the external-authorization waiting-footer
  // seams added by the external-actor authorization feature. The sliced clause
  // runs under `with(scope)` and cannot see worker-pool's module imports, so the
  // real pure helpers must be injected like the other terminal-path bindings.
  if (!('externalAuthorizationTerminalReceiptKindFor' in scope)) {
    scope.externalAuthorizationTerminalReceiptKindFor = externalAuthorizationTerminalReceiptKindFor;
  }
  if (!('recordExternalAuthorizationWaitCard' in scope)) {
    scope.recordExternalAuthorizationWaitCard = recordExternalAuthorizationWaitCard;
  }
  if (!('notifyExternalAuthorizationWaitCard' in scope)) {
    scope.notifyExternalAuthorizationWaitCard = notifyExternalAuthorizationWaitCard;
  }
  if (!('dashboardEventBus' in scope)) scope.dashboardEventBus = dashboardEventBus;
  if (!('sanitizeQoderRuntimeMode' in scope)) scope.sanitizeQoderRuntimeMode = sanitizeQoderRuntimeMode;
  if (!('boundQoderAvailableCommands' in scope)) scope.boundQoderAvailableCommands = boundQoderAvailableCommands;
  if (!('clearQoderLiveMetadata' in scope)) scope.clearQoderLiveMetadata = loadWorkerPoolFunction('clearQoderLiveMetadata', scope);
  // Hosted Edge M4's turn_terminal / origin-publication clauses call the
  // daemon-memory turn provenance store. Sliced clauses run under `with(scope)`
  // and cannot see worker-pool's module import; reply-card fixtures do not model
  // hosted turn authority, so inert defaults keep terminal settlement executable
  // (the production singleton is covered by hosted-turn-provenance tests).
  if (!('hostedTurnProvenance' in scope)) {
    scope.hostedTurnProvenance = {
      bind: () => undefined,
      bindForDispatch: () => undefined,
      bindMessage: () => undefined,
      boundSourceRefForTurn: () => undefined,
      releaseTurn: () => false,
    };
  }
  if (!('rememberHostedTurnSource' in scope)) scope.rememberHostedTurnSource = rememberHostedTurnSource;
  // The internal-task execution chain made the turn_terminal clause probe
  // durable internal-parent park evidence (InternalParentWaitStore.read) and
  // internalTaskWorkerInitFlags. Sliced clauses run under a raw `with(scope)`
  // and cannot see worker-pool's import/module scope; ordinary reply-card
  // fixtures have no internal wait state, so inert defaults keep master
  // terminal behaviour. Feature fixtures inject the real store/flags explicitly.
  if (!('InternalParentWaitStore' in scope)) {
    scope.InternalParentWaitStore = class { read(): undefined { return undefined; } };
  }
  if (!('internalTaskWorkerInitFlags' in scope)) {
    scope.internalTaskWorkerInitFlags = () => ({});
  }
  // The absorbed_reply success path retires a card commentary note once the
  // same text has its own standalone delivery. Extracted-clause fixtures focus
  // on delivery identity/ordering and use minimal ds objects without a
  // replyExecutionStarts map; the real discard is covered through the full
  // worker-pool handler in recall-frozen-cards.
  if (!('discardPublicCommentaryText' in scope)) {
    scope.discardPublicCommentaryText = () => false;
  }
  if (!('isSupersededByNewerInputFailure' in scope)) {
    scope.isSupersededByNewerInputFailure = isSupersededByNewerInputFailure;
  }
  if (!('isSupersededFinalDeliveryEligible' in scope)) {
    scope.isSupersededFinalDeliveryEligible = isSupersededFinalDeliveryEligible;
  }
  if (!('hasSupersededSameConversationFollowUpWithStores' in scope)) {
    scope.hasSupersededSameConversationFollowUpWithStores = hasSupersededSameConversationFollowUpWithStores;
  }
  if (!('turnHasOwnDurableFinal' in scope)) {
    scope.turnHasOwnDurableFinal = turnHasOwnDurableFinal;
  }
  if (!('codexAppSupersededHeadMatchesSuccessor' in scope)) {
    scope.codexAppSupersededHeadMatchesSuccessor = codexAppSupersededHeadMatchesSuccessor;
  }
  if (!('frozenReplyTargetForTurnOrigin' in scope)) {
    scope.frozenReplyTargetForTurnOrigin = frozenReplyTargetForTurnOrigin;
  }
  if (!('claimSupersededLegacyFailureCard' in scope)) {
    scope.claimSupersededLegacyFailureCard = (_ds: unknown, _turnId: string) => () => {};
  }
  if (!('interruptSupersededTurnReplyCard' in scope)) {
    scope.interruptSupersededTurnReplyCard = interruptSupersededTurnReplyCard;
  }
  if (!('hasCompletedTurn' in scope)) {
    scope.hasCompletedTurn = hasCompletedTurn;
  }
  if (!('latestTurnOutcomeStatus' in scope)) {
    scope.latestTurnOutcomeStatus = latestTurnOutcomeStatus;
  }
  // The turn_terminal / unstarted-expiry clauses release an unanswered
  // bot-round admitted turn through worker-pool's module-local helper. Sliced
  // clauses run under a raw `with(scope)` and cannot see module-local
  // declarations; reply-card fixtures do not enable bot-round SQLite tracking,
  // so an inert no-op keeps terminal settlement executable (the real release
  // path is covered end-to-end by test/bot-round-turn-terminal-release.test.ts).
  if (!('releaseBotRoundAdmittedTurn' in scope)) {
    scope.releaseBotRoundAdmittedTurn = () => {};
  }
  // Personal-substitute final-output and lifecycle seams. Reply-card fixtures
  // model ordinary Bot turns; provide inert defaults so extracted clauses can
  // execute without the full worker-pool module graph. Tests that exercise
  // substitute delivery can inject real spies through `scope`.
  if (!('personalSubstituteReactions' in scope)) {
    scope.personalSubstituteReactions = {
      begin: () => {},
      delivered: () => {},
      end: () => {},
      endWorkerTurn: () => {},
      endSession: () => {},
      track: () => {},
    };
  }
  if (!('retireStoppedSubstitute' in scope)) scope.retireStoppedSubstitute = () => false;
  if (!('personalFinalFormat' in scope)) scope.personalFinalFormat = () => undefined;
  if (!('personalReplyPolicy' in scope)) scope.personalReplyPolicy = (policy: unknown) => policy;
  if (!('isPersonalSubstituteTurn' in scope)) scope.isPersonalSubstituteTurn = () => false;
  if (!('isSubstituteTurn' in scope)) scope.isSubstituteTurn = () => false;
  if (!('substituteOwnerDeliveryDecision' in scope)) {
    scope.substituteOwnerDeliveryDecision = () => 'not_requested';
  }
  if (!('resolveEffectiveSubstituteMode' in scope)) scope.resolveEffectiveSubstituteMode = () => undefined;
  if (!('substituteOwnerTextRequestExceedsLimit' in scope)) {
    scope.substituteOwnerTextRequestExceedsLimit = () => false;
  }
  if (!('sendSubstituteOwnerFinal' in scope)) {
    scope.sendSubstituteOwnerFinal = async () => ({ messageId: 'om_harness_substitute' });
  }
  if (!('SubstituteOwnerSendError' in scope)) {
    scope.SubstituteOwnerSendError = class extends Error {
      code = 'harness_substitute_error';
      uncertain = false;
    };
  }
  if (!('substituteOwnerFailureNoticeKey' in scope)) {
    scope.substituteOwnerFailureNoticeKey = (code: string) => code;
  }
  if (!('terminalSubstituteOwnerSendFailure' in scope)) {
    scope.terminalSubstituteOwnerSendFailure = () => false;
  }
  const code = workerPoolSlice(`messages:${JSON.stringify([asynchronous, names])}`, pool => {
    const ts = typescript();
    const clauses: string[] = [];
    function visit(node: ts.Node) {
      if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression) && names.includes(node.expression.text)) clauses.push(node.getText(pool));
      ts.forEachChild(node, visit);
    }
    visit(pool);
    if (clauses.length !== names.length) throw new Error('pool IPC handler missing');
    return ts.transpileModule(`${asynchronous ? 'async ' : ''}function handle(msg: any) { switch (msg.type) { ${clauses.join('\n')} } }`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
  });
  // The generated wrapper is deterministic for a given clause set; reuse the
  // compiled factory across calls while still invoking it per scope so the
  // returned handler closes over that call's fixture scope.
  let handlerFactory = messageHandlerFactories.get(code);
  if (!handlerFactory) {
    handlerFactory = new Function('scope', `with (scope) { ${code}; return handle; }`) as (scope: Record<string, unknown>) => any;
    messageHandlerFactories.set(code, handlerFactory);
  }
  return handlerFactory(scope);
}

