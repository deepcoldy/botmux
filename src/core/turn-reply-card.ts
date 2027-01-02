import { codexAppExecutionLine } from './stream-card-activity.js';
import { attachOncallGroupButton, prepareNativeOncallCard, recordOncallGroupDelivery } from '../im/lark/oncall-group.js';
import { oncallSourceEnabled, OncallGroupStore } from '../services/oncall-group-store.js';
import { join } from 'node:path';
import { oncallPrivateIntakeEnabled } from '../services/oncall-group-policy.js';
import { OncallPrivateIntakeStore } from '../services/oncall-private-intake.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { config } from '../config.js';
import { sandboxEnabled } from '../adapters/backend/sandbox.js';
import { sandboxBoolValue } from '../adapters/cli/sandbox-mode.js';
import { getBot } from '../bot-registry.js';
import { cotMessageCarriesTurn, cotThinkingEnabled, handleCotThinkingUpdate, finalizeCotMessage, hasCotMessageForTurn, prepareCotMessageBeforeReply } from '../im/lark/cot-message.js';
import { normalizeCostDisplay, normalizeUsageDisplay } from '../bot-registry.js';
import { getSessionUsageSnapshot } from './cost-calculator.js';
import { liveTraexHomeForDaemonSession } from './dashboard-rows.js';
import { withCardRuntimeIdentity } from './card-runtime-identity.js';
import { controllerForSession } from './session-controller.js';
import { estimateRemoteTokensCostUsd, resolveCardCost, resolveCardPricingConfig, resolvePricingConfig } from '../services/model-pricing.js';
import { mergeStatuslineAndCostIntoCardUsage } from '../services/card-statusline-merge.js';
import { normalizeRemoteRunnerBackendState, normalizeRemoteRunnerUsageReport } from '../adapters/backend/remote-runner-protocol.js';
import type { CliId } from '../adapters/cli/types.js';
import { withModelDisplayName } from '../services/model-display-name.js';
import { boundThoughtHeading } from '../services/task-progress-activity.js';
import { localeForBot, t as tr } from '../i18n/index.js';
import { LocalAddressOutboundError, prepareLocalAddressContent, sanitizeLocalAddressText } from '../im/lark/local-address-policy.js';
import { localAddressContextForBot, replayVettedBody } from '../im/lark/local-address-context.js';
import { isLarkContentAuditError } from '../im/lark/content-audit.js';
import {
  cardAttemptFailureMayHaveCommitted,
  isNonRetryableReplyCardContentError,
  markErrorWithPriorUncertainCardAttempt,
} from '../im/lark/card-text-fallback.js';
import { sendWithContentAuditRedaction } from '../im/lark/content-audit-redaction.js';
import { logger } from '../utils/logger.js';
import { getAskSnapshot, invalidateReplyCardAsks } from './ask-broker.js';
import { readExplicitAskCardResult } from './explicit-ask-continuation.js';
import { getSession } from '../services/session-store.js';
import { MessageWithdrawnError, uploadFile, replyMessage, sendMessage, deleteMessage } from '../im/lark/client.js';
import {
  computeLarkProgressRateLimitBackoffMs,
  isLarkRateLimitOrCooldownError,
} from '../im/lark/api-gate.js';
// Name/business-code predicate rather than the error class: many test suites
// mock the lark client module with a hand-written factory that omits the class
// export, and a value import would make Bun fail on the missing binding.
import { isMessageUpdateExpiredError } from './streaming-card-post-slot.js';
import { observeAcknowledgedGroupPublication, patchPublishedGroupCard, readGroupContextAuthorOrigin } from '../services/group-context-publication.js';
import { appendFailedPromptActions } from '../im/lark/failed-prompt-card.js';
import { hasProtectedSessionMutationOwnership } from './session-mutation-guard.js';
import { isRemoteBackendSession } from './persistent-backend.js';
import { isSharedAdoptSession } from './shared-adopt.js';
import { isSupersededByNewerInputFailure } from '../services/turn-failure-notice.js';
import { buildTurnReplyCard, keepPublishedTaskProgress, publicReplyCardActivity, publicReplyCardTools, replyCardPresentation } from '../im/lark/turn-reply-card.js';
import { supportsTaskSummary } from '../services/task-progress-activity.js';
import { codexPlanStart, isBotTaskProgressEnabled, readRenderableSessionTaskProgress } from './task-progress-display.js';
import {
  normalizeReplyCardMode, replyCardIsTerminal, replyCardTurnStartedAtMs, supportsUnifiedReplyCardCli, TurnReplyCardStore,
  type ReplyCardStage, type TurnReplyCardMode, type TurnReplyCardEvent, type TurnReplyCardKey, type TurnReplyCardRecord,
} from '../services/turn-reply-card.js';
import type { OutputSink } from '../services/output-delivery-journal.js';
import {
  resolveSettledReplyCardProcess, settledReplyCardProcessAction, settledReplyCardProcessDelayFor, SETTLED_REPLY_CARD_PROCESS_CATCH_UP_MS,
  type SettledReplyCardProcessAction,
} from '../services/settled-reply-card-process.js';
import { isSubstituteTurn, resolveReplyCardTargetMessageId, frozenReplyContextForTurn, type SessionReplyTarget } from './reply-target.js';
import { replyFooterHomeAnchorForRecord as replyFooterHomeAnchorForStoredRecord,
  stripReplyFooterSessionNameForRecord as stripReplyFooterSessionNameForStoredRecord,
  type ReplyFooterHomeAnchor } from '../im/lark/reply-footer-home.js';
import { takeLarkDeliveryTarget } from '../im/lark/delivery-target.js';
import { replyFooterShortSessionId, stripReplyFooterSessionName } from '../services/reply-card-render.js';
import { hasProgressBridgeReplyMarker } from '../services/bridge-reply-marker.js';
import { finalBridgeSendMarkerCoversOwnThread } from '../services/bridge-fallback-gate.js';
import { TurnSendLedger, type TurnSendLedgerRecord } from '../services/turn-send-ledger.js';
import { turnInactivityStageLabel } from '../i18n/turn-inactivity.js';
import { isSilentScheduledTurn } from './silent-schedule-turns.js';
import { privateReplyEnabled } from './private-reply.js';
import { isHumanReplyCardTriggerTurn } from './turn-origin.js';
import { isDutyOwnerTurn, isDutyTurn } from '../utils/duty-turn.js';
import { isWebhookCredentialTurn } from './workflow-event-turn.js';
import { isTriggerFinalSuppressed } from './trigger-final-suppression.js';
import { hasPendingTriggerStreamingCard } from './trigger-streaming-card.js';
import type { TurnResult, TurnDeliveryReceipt } from '../services/turn-result.js';
import { isDocNativeSession, larkTransportEnabled, sessionAnchorId, type DaemonSession } from './types.js';

/** Every native write, including overflow files, retains the record owner's gate. */
export type ReplyCardSender = (
  content: string, msgType: string, uuid: string, beforeWrite: () => void | Promise<void>,
  options?: { maxRateLimitRetries?: number },
) => Promise<string>;

const TOOLS_DEBOUNCE_MS = 1_200;

/** Live cosmetic progress updates give up immediately on Lark 429 / cooldown so
 *  they never hold the card lock or block a completed final reply. */
function isLiveProgressReplyCardEvent(event: TurnReplyCardEvent, liveProgressOption?: boolean): boolean {
  if (liveProgressOption === true) return true;
  if (event.kind === 'tools' || event.kind === 'stage' || event.kind === 'start') return true;
  if (event.kind === 'phase' && event.phase !== 'stopping') return true;
  return false;
}

/** Shared by live, recovery and settled-process daemon publishers. An existing
 * message always requires its persisted delivery proof; only a first create may
 * use the current immutable target snapshot. */
export function stripReplyFooterSessionNameForRecord(
  record: TurnReplyCardRecord | undefined, anchor: ReplyFooterHomeAnchor, body: string,
  createTarget?: SessionReplyTarget,
): string {
  return stripReplyFooterSessionNameForStoredRecord(record, anchor, body, createTarget);
}

/** Recovery has no DaemonSession. Restore the scope/root from its session row;
 * a missing row deliberately degrades to thread/unknown and strips the name. */
export function replyFooterHomeAnchorForRecord(record: TurnReplyCardRecord): ReplyFooterHomeAnchor {
  const session = (() => { try { return getSession(record.sessionId); } catch { return undefined; } })();
  return replyFooterHomeAnchorForStoredRecord(record, session);
}

const modes = new WeakMap<DaemonSession, Map<string, TurnReplyCardMode>>();
const processStartedAtMs = Date.now();

export function replyCardKey(ds: DaemonSession, turnId: string, dispatchAttempt?: number): TurnReplyCardKey {
  return { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId, dispatchAttempt };
}

/** Shared by turn delivery and Ask admission; never reads or creates card records. */
export function replyCardSandboxBlocked(ds: DaemonSession): boolean {
  let cfg;
  try { cfg = getBot(ds.larkAppId).config; } catch { return true; }
  // The shared record directory (including lock/overflow files) is deliberately
  // outside the sandbox allow-list. Check before cached or persisted modes;
  // otherwise the daemon creates a card the sandboxed sender cannot update.
  // Live workers keep their frozen isolation state when bot settings change.
  // Tri-state with FROZEN PRECEDENCE preserved (the ?? chain): an explicit
  // false/'off' on the session or initConfig means this session was created
  // unsandboxed and must not retroactively block when the live bot toggle is
  // later turned on. Only when no frozen value exists do we fall back to the
  // live cfg. sandboxBoolValue accepts 'scratch' as well as oncall/true.
  const frozenSandbox = ds.session.sandbox ?? ds.initConfig?.sandbox ?? cfg.sandbox;
  return sandboxBoolValue(frozenSandbox)
    || sandboxBoolValue(ds.initConfig?.sandbox)
    || (ds.initConfig?.readIsolation ?? cfg.readIsolation) === true
    || sandboxEnabled();
}

function isRecoveryContinuationTurn(ds: DaemonSession, turnId: string): boolean {
  const s = ds.session;
  const ordinary = s.ordinaryTurnRecovery;
  if (ordinary && ordinary.currentTurnId === turnId && ordinary.logicalTurnId !== turnId) return true;
  if (s.failedTurnRecovery?.turnId === turnId) return true;
  const readonly = s.readonlyTaskContinuation;
  if (readonly && readonly.currentTurnId === turnId && readonly.logicalTurnId !== turnId) return true;
  return false;
}

/** Whether a non-`om_` `trg_` turn is eligible for the unified dynamic reply card:
 *  - genuinely human-triggered (registered by `trigger-session` for a non-internal
 *    `ui` request, or already holding a persisted unified card record across restart);
 *  - not a duty, webhook-credential, internal-parent, HTTP wait/async, suppressed,
 *    handoff-live-card, message-listener, workflow-node, or recovery turn;
 *  - anchored to a real Feishu `om_…` reply target so every Lark reply/thread
 *    API call uses a real message_id and never passes `trg_…`. */
export function isEligibleHumanTriggerReplyCardTurn(
  ds: DaemonSession,
  turnId: string,
  hasPersistedUnifiedRecord = false,
): boolean {
  if (!turnId.startsWith('trg_')) return false;
  if (isDutyTurn(turnId) || isDutyOwnerTurn(turnId)) return false;
  if (turnId.startsWith('trg_runas_internal_') || isWebhookCredentialTurn(turnId)) return false;
  if (ds.pendingWaitPromises?.has(turnId) || ds.asyncTriggerResults?.has(turnId)) return false;
  if (isTriggerFinalSuppressed(ds, turnId) || ds.suppressedFinalOutputTurns?.has(turnId)) return false;
  if (hasPendingTriggerStreamingCard(ds, turnId) || ds.session.handoffLiveCard?.turnId === turnId) return false;
  if (ds.session.messageListenerRun || ds.session.workflowNode) return false;
  if (isRecoveryContinuationTurn(ds, turnId)) return false;
  if (!hasPersistedUnifiedRecord && !isHumanReplyCardTriggerTurn(turnId)) return false;
  return resolveReplyCardTargetMessageId(ds, turnId) !== undefined;
}

/** Freeze display mode per accepted turn. Unsupported entry points keep their
 * established delivery contract, including sandbox, API-only, v3, adoption and VC. */
export function replyCardModeFor(ds: DaemonSession, turnId = ds.currentTurnId): TurnReplyCardMode {
  if (!turnId || privateReplyEnabled(ds.session) || replyCardSandboxBlocked(ds)) return 'legacy';
  let snapshot = modes.get(ds);
  if (!snapshot) { snapshot = new Map(); modes.set(ds, snapshot); }
  const prior = snapshot.get(turnId);
  if (prior) return prior;
  let cfg;
  try { cfg = getBot(ds.larkAppId).config; } catch { return 'legacy'; }
  const cli = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? cfg.cliId;
  const existing = new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, turnId));
  let mode: TurnReplyCardMode = existing?.mode ?? normalizeReplyCardMode(cfg.replyCardMode);
  const turnEligible = turnId.startsWith('om_')
    || isEligibleHumanTriggerReplyCardTurn(ds, turnId, existing !== undefined);
  if (!turnEligible || !ds.chatId.startsWith('oc_') || !supportsUnifiedReplyCardCli(cli)
    || !larkTransportEnabled({ chatId: ds.chatId, apiOnly: cfg.apiOnly })
    || isDocNativeSession(ds) || ds.session.vcMeetingReceiver || ds.session.deferredScheduleRun
    || ds.adoptedFrom || ds.session.adoptedFrom || ds.session.headless
    || ['riff', 'mojo'].includes(ds.session.backendType ?? ds.initConfig?.backendType ?? '')
    || isSubstituteTurn(ds, turnId) || isSilentScheduledTurn(ds, turnId)
    || ds.docCommentTurns?.has(turnId)) {
    mode = 'legacy';
  }
  if (mode !== 'legacy') {
    const record = new TurnReplyCardStore(config.session.dataDir).prepareSync(replyCardKey(ds, turnId), {
      mode, chatId: ds.chatId, rootId: sessionAnchorId(ds),
      nativeCot: cfg.replyCardNativeCot === true && (ds.cotForced === true || !cfg.noCotChats?.includes(ds.chatId)),
    });
    mode = record.mode;
  }
  snapshot.set(turnId, mode);
  if (snapshot.size > 512) snapshot.delete(snapshot.keys().next().value!);
  return mode;
}

/** Admission fixes the channel order. Enabling native CoT after an answer is
 * already visible applies next turn, instead of inserting thinking below it. */
function nativeThinkingOwner(ds: DaemonSession, owns?: () => boolean): () => boolean {
  const session = ds.session;
  const worker = ds.worker;
  const generation = ds.workerGeneration;
  const controller = controllerForSession(ds);
  const currentRuntime = () => controller?.currentRuntime() ?? session.sessionRuntimeContract?.session.activeRuntime;
  const runtime = currentRuntime();
  return () => ds.session === session && ds.worker === worker && ds.workerGeneration === generation
    && session.status !== 'closed'
    && currentRuntime()?.runtimeId === runtime?.runtimeId
    && currentRuntime()?.epoch === runtime?.epoch
    && owns?.() !== false;
}

export function updateReplyCardNativeThinking(ds: DaemonSession, msg: ToolsUpdate, owns?: () => boolean): void {
  const record = new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, msg.turnId, msg.dispatchAttempt))
    ?? new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, msg.turnId));
  // After native thinking handed this turn back to the answer card, keep it
  // there: re-enabling the channel mid-turn must not show the same progress
  // twice. `/cot show` explicitly asks for both.
  const handedBack = record?.nativeCotHandedBack === true && !ds.cotForced;
  if (record?.nativeCot && !handedBack && ((!record.nativeCotReady && !record.messageId) || hasCotMessageForTurn(ds, msg))) {
    handleCotThinkingUpdate(ds, { type: 'thinking_update', ...msg }, record.mode, nativeThinkingOwner(ds, owns));
  }
}

/** A replacement worker must negotiate its own terminal_input capability. */
export function remoteReplyCardCanStop(ds: DaemonSession): boolean {
  return !!ds.worker && !ds.worker.killed && ds.activeTurnControls?.worker === ds.worker
    && ds.activeTurnControls.interrupt;
}

export function replyCardDispatchAttempt(ds: DaemonSession, turnId: string): number | undefined {
  if (ds.managedTurnOrigin?.turnId === turnId) return ds.managedTurnOrigin.dispatchAttempt;
  if (ds.turnDispatchAttemptHighWater?.turnId === turnId) return ds.turnDispatchAttemptHighWater.dispatchAttempt;
  if (ds.session.readonlyTaskContinuation?.currentTurnId === turnId) return ds.session.readonlyTaskContinuation.currentDispatchAttempt;
  return ds.lastThinkingUpdate?.turnId === turnId ? ds.lastThinkingUpdate.dispatchAttempt : undefined;
}

/** Frozen native admission still needs a publisher before its first POST. */
export function replyCardAwaitsNativeThinking(ds: DaemonSession, turnId: string): boolean {
  const store = new TurnReplyCardStore(config.session.dataDir);
  const record = store.read(replyCardKey(ds, turnId, replyCardDispatchAttempt(ds, turnId)))
    ?? store.read(replyCardKey(ds, turnId));
  return record?.nativeCot === true && !record.nativeCotReady;
}

/** Resolves whether the native thinking display is live for this turn. Only a
 * live display may take over passive progress from the answer card. */
export async function prepareReplyCardNativeThinking(ds: DaemonSession, turnId: string, dispatchAttempt?: number, owns?: () => boolean): Promise<boolean> {
  const store = new TurnReplyCardStore(config.session.dataDir);
  const record = store.read(replyCardKey(ds, turnId, dispatchAttempt)) ?? store.read(replyCardKey(ds, turnId));
  const binding = { turnId, dispatchAttempt: dispatchAttempt ?? replyCardDispatchAttempt(ds, turnId) };
  if (record?.nativeCot && ((!record.nativeCotReady && !record.messageId) || hasCotMessageForTurn(ds, binding))) {
    return prepareCotMessageBeforeReply(ds, binding, nativeThinkingOwner(ds, owns));
  }
  return false;
}

/**
 * 统一回复卡片的所有 PATCH 都走这里：卡片里一旦写进最终回复，之后每次重绘（终态、
 * 恢复、提问）都会再带上原文，被内容安全审计拒收时同样打码副本重发一次。
 */
export function patchReplyCardWithAuditRedaction(
  larkAppId: string, card: string, label: string, patch: (body: string) => Promise<void>,
): Promise<void> {
  return sendWithContentAuditRedaction({
    content: card, msgType: 'interactive', send: patch,
    note: tr('worker.final_output_content_audit_redacted_note', undefined, localeForBot(larkAppId)),
    log: line => logger.warn(`[reply-card] patch ${label} ${line}`),
  });
}

export async function updateTurnReplyCard(
  ds: DaemonSession, turnId: string, event: TurnReplyCardEvent, send: ReplyCardSender,
  options: {
    dispatchAttempt?: number; owns?: () => boolean; forceVisible?: boolean;
    /** Explicit live-progress hint for pre-turn placeholder refreshes. */
    liveProgress?: boolean;
    /** Immutable visible destination for this turn; final_output supplies its frozen target. */
    deliveredTarget?: SessionReplyTarget;
    /** The card settled before this repaint: the session's usage, and its checklist once
     * another turn is current, may be a later turn's, so the card keeps its own. */
    settledEarlier?: boolean;
    onPublication?: (publication: {
      output: TurnResult['output'];
      receipt: Pick<TurnDeliveryReceipt, 'status' | 'messages' | 'reason'>;
    }) => void;
  } = {},
) {
  if (event.kind === 'next_step_sent' && (privateReplyEnabled(ds.session) || replyCardSandboxBlocked(ds))) return undefined;
  const key = replyCardKey(ds, turnId, options.dispatchAttempt);
  const store = new TurnReplyCardStore(config.session.dataDir);
  // A submitted row belongs to the already-published historical card, even
  // after admission starts a new turn or the configured display mode changes.
  const submittedRecord = event.kind === 'next_step_sent' ? store.read(key) : undefined;
  if (event.kind === 'next_step_sent' && (!submittedRecord || submittedRecord.withdrawn
    || submittedRecord.messageId !== event.messageId || submittedRecord.chatId !== ds.chatId
    || submittedRecord.rootId !== sessionAnchorId(ds))) return undefined;
  const mode = submittedRecord?.mode ?? replyCardModeFor(ds, turnId);
  if (mode === 'legacy') return undefined;
  const acknowledged = new Map<string, 'primary' | 'attachment'>();
  const publication = (output: TurnResult['output'], status: TurnDeliveryReceipt['status'], reason?: string): void => {
    if (event.kind !== 'final') return;
    try {
      options.onPublication?.({
        output,
        receipt: { status, messages: [...acknowledged].map(([messageId, kind]) => ({ messageId, kind }))
          .sort((first, second) => first.kind === second.kind ? 0 : first.kind === 'primary' ? -1 : 1),
          ...(reason ? { reason } : {}) },
      });
    } catch {}
  };
  const session = ds.session;
  const chatId = ds.chatId;
  const anchor = sessionAnchorId(ds);
  // Freeze the actual per-turn destination before any await. A final_output
  // caller may carry an older frozen target; all other daemon card events use
  // the same immutable reply context as scopedReply.
  const deliveredTarget = options.deliveredTarget ?? frozenReplyContextForTurn(ds, turnId).target;
  // Existing cards keep their acknowledged route across PATCH-only calls. If a
  // legacy record already has a message ID but no delivery proof, unknown stays
  // unknown; only a first create may use this invocation's intent/receipt.
  const priorRecord = store.read(key);
  let actualDeliveredTarget = priorRecord?.messageId ? priorRecord.deliveredTarget : deliveredTarget;
  const footerHomeAnchor = { chatId: ds.chatId, scope: ds.scope, rootMessageId: ds.session.rootMessageId };
  /** Every daemon create/PATCH, including pending-body replay, crosses this
   * privacy boundary. Existing messages require persisted delivery evidence;
   * only a first create may use the frozen target because the store writes its
   * deliveredTarget after the provider acknowledges the POST. */
  const stripReplyFooterSessionNameUnlessHome = (body: string): string => {
    let record: TurnReplyCardRecord | undefined;
    try { record = store.read(key); } catch { return stripReplyFooterSessionName(body, replyFooterShortSessionId(ds.session.sessionId)); }
    return stripReplyFooterSessionNameForRecord(record, footerHomeAnchor, body, deliveredTarget);
  };
  const beforeEffect = () => {
    if (ds.session !== session || session.status === 'closed' || options.owns?.() === false
      || ds.larkAppId !== key.larkAppId || ds.session.sessionId !== key.sessionId
      || ds.chatId !== chatId || sessionAnchorId(ds) !== anchor
      || getBot(ds.larkAppId).config.apiOnly || isSilentScheduledTurn(ds, turnId)
      || (event.kind === 'next_step_sent' && (privateReplyEnabled(session) || replyCardSandboxBlocked(ds)))
      || (ds.chatType !== 'p2p' && oncallPrivateIntakeEnabled(getBot(ds.larkAppId).config.oncallGroup, chatId))) {
      throw new Error('Reply-card turn no longer owns delivery');
    }
  };
  beforeEffect();
  if (event.kind === 'final' || event.kind === 'terminal' || event.kind === 'display_retired') {
    const skipAbsorb = event.kind === 'display_retired' && event.silent === true
      && !priorRecord?.messageId && !priorRecord?.pendingCreate && !priorRecord?.finalCard;
    await settlePendingTurnReplyTools(ds, turnId, options.dispatchAttempt, { skipAbsorb });
    beforeEffect();
  }
  const liveProgress = isLiveProgressReplyCardEvent(event, options.liveProgress);
  const progressRateLimitOpts = liveProgress ? { maxRateLimitRetries: 0 } : undefined;
  if (event.kind === 'display_retired' || (event.kind === 'terminal' && !event.disconnected)) invalidateReplyCardAsks(key, 'Turn finished');
  await store.prepare(key, { mode, chatId: ds.chatId, rootId: sessionAnchorId(ds),
    nativeCot: store.read(replyCardKey(ds, turnId))?.nativeCot });
  const cfg = getBot(ds.larkAppId).config;
  const privateIntake = ds.chatType === 'p2p' ? new OncallPrivateIntakeStore(config.session.dataDir).find(ds.larkAppId, ds.chatId, anchor) : undefined;
  const oncallEnabled = (ds.chatType !== 'p2p' || !!privateIntake) && (oncallSourceEnabled(cfg.oncallGroup, { chatId, privateIntake })
    || new OncallGroupStore(config.session.dataDir).getRequest({ appId: ds.larkAppId, sessionId: session.sessionId,
      chatId: ds.chatId, messageId: '', questionId: turnId, answer: '' })?.status === 'succeeded');
  const oncallTurn = oncallEnabled ? new OncallGroupStore(config.session.dataDir).registerTurn(ds.larkAppId, session.sessionId, turnId, { chatId: ds.chatId, rootId: anchor }) : undefined;
  const nativeOncallLink = oncallEnabled && !privateIntake ? await prepareNativeOncallCard(ds.larkAppId, ds.chatId, turnId, session.sessionId) : undefined;
  const indexOncall = (messageId: string, body: string) => {
    if (!oncallEnabled || !messageId) return;
    recordOncallGroupDelivery(config.session.dataDir, { appId: ds.larkAppId, chatId: ds.chatId, messageId,
      sessionId: session.sessionId, rootId: sessionAnchorId(ds), questionId: turnId, turnNumber: oncallTurn, dispatchAttempt: key.dispatchAttempt,
      deliveredTarget: actualDeliveredTarget,
      answer: privateIntake ? '' : event.kind === 'final' ? event.text : '', card: JSON.parse(body), nativeLink: nativeOncallLink, privateIntake });
  };
  const groupContextAuthorOrigin = event.kind === 'final' ? readGroupContextAuthorOrigin({
    appId: ds.larkAppId, chatId: ds.chatId, sessionId: session.sessionId, turnId,
    nativeSessionId: session.cliSessionId, cliId: session.cliLaunchSnapshot?.cliId ?? session.cliId ?? cfg.cliId,
    workerGeneration: session.workerGeneration,
  }) : undefined;
  const showLiveUsage = normalizeUsageDisplay(cfg) === 'streaming';
  const costDisplay = normalizeCostDisplay(cfg);
  let usage: import('../im/lark/md-card.js').CardUsageSnapshot | undefined;
  if (!options.settledEarlier && (showLiveUsage || costDisplay !== 'off')) {
    try {
      const backendType = ds.initConfig?.backendType ?? ds.session.backendType;
      if (backendType === 'remote-runner') {
        const remoteUsage = normalizeRemoteRunnerUsageReport(ds.session.remoteRunnerUsage);
        const remoteState = normalizeRemoteRunnerBackendState(ds.session.remoteBackendState);
        if (remoteUsage && remoteState && remoteUsage.generation === remoteState.generation) {
          const estimatedUsd = costDisplay !== 'off'
            ? estimateRemoteTokensCostUsd(
                remoteUsage.snapshot.tokens,
                remoteUsage.snapshot.model ?? ds.activeModel ?? ds.session.model,
                resolveCardPricingConfig(cfg.pricing),
                { modelAttributionIncomplete: remoteUsage.snapshot.modelAttributionIncomplete },
              )
            : null;
          const cost = resolveCardCost({
            costDisplay,
            pricing: cfg.pricing,
            snapshot: estimatedUsd !== null ? { costUsd: estimatedUsd } : undefined,
          });
          usage = showLiveUsage
            ? { ...remoteUsage.snapshot, ...(cost ? { cost } : {}) }
            : { context: null, tokens: null, ...(cost ? { cost } : {}) };
        }
      } else {
        const resolvedCliId = (ds.session.cliLaunchSnapshot?.cliId
          ?? ds.session.cliId
          ?? ds.session.adoptedFrom?.cliId
          ?? ds.adoptedFrom?.cliId
          ?? cfg.cliId) as CliId;
        const cliSessionId = ds.session.cliSessionId
          ?? ds.session.adoptedFrom?.sessionId
          ?? ds.adoptedFrom?.sessionId;
        const cwd = ds.workingDir
          ?? ds.session.workingDir
          ?? ds.session.adoptedFrom?.cwd
          ?? ds.adoptedFrom?.cwd;
        const rawSnapshot = getSessionUsageSnapshot({
          cliId: resolvedCliId, sessionId: ds.session.sessionId,
          cliSessionId, cwd,
          larkAppId: ds.larkAppId, fresh: event.kind === 'final' || event.kind === 'terminal',
          ...(resolvedCliId === 'traex'
            ? { traeHome: liveTraexHomeForDaemonSession(ds) }
            : {}),
          pricing: costDisplay !== 'off'
            ? resolveCardPricingConfig(cfg.pricing)
            : resolvePricingConfig(cfg.pricing),
        });
        const expectedModel = (!ds.statuslineActiveModelStale && !ds.activeModelFromSeed
          ? ds.activeModel?.trim()
          : undefined) || rawSnapshot.tokens?.model?.trim() || ds.session.model;
        const merged = mergeStatuslineAndCostIntoCardUsage({
          snapshot: rawSnapshot,
          cliId: resolvedCliId,
          dataDir: config.session.dataDir,
          sessionId: ds.session.sessionId,
          cliSessionId,
          cwd,
          larkAppId: ds.larkAppId,
          expectedModel,
          notBefore: ds.statuslineNotBeforeMs,
          launchGen: ds.statuslineLaunchGen,
          includeQuota: false,
          includeRateLimits: false,
          costDisplay,
          pricing: cfg.pricing,
          preferTranscriptCost: event.kind === 'final' || event.kind === 'terminal',
        });
        usage = showLiveUsage
          ? merged
          : { context: null, tokens: null, ...(merged.cost ? { cost: merged.cost } : {}) };
      }
    } catch { /* missing native usage is omitted */ }
  }
  const transport = {
    // The unified reply card is its own snapshot exit: bind the bot's display
    // map here too, otherwise working/progress cards keep the raw runtime ID.
    usage: options.settledEarlier ? undefined : withModelDisplayName(
      withCardRuntimeIdentity(ds, usage ?? { context: null, tokens: null }, ds.session.cliId ?? cfg.cliId),
      cfg.modelDisplayNames,
    ),
    beforeEffect,
    deliveredTarget: () => actualDeliveredTarget,
    beforeCreate: () => prepareReplyCardNativeThinking(ds, turnId, options.dispatchAttempt, options.owns),
    nativeThinkingLive: () => cotMessageCarriesTurn(ds, { turnId, dispatchAttempt: options.dispatchAttempt ?? replyCardDispatchAttempt(ds, turnId) }),
    send: async (body, uuid) => {
      if (event.kind === 'next_step_sent') throw new Error('Submitted next step must not create a card');
      body = stripReplyFooterSessionNameUnlessHome(body);
      body = prepareLocalAddressContent(body, 'interactive', localAddressContextForBot(ds.larkAppId, ds.workingDir ?? ds.session.workingDir));
      const messageId = progressRateLimitOpts
        ? await send(body, 'interactive', uuid, beforeEffect, progressRateLimitOpts)
        : await send(body, 'interactive', uuid, beforeEffect);
      if (messageId) actualDeliveredTarget = takeLarkDeliveryTarget(ds.larkAppId, messageId) ?? actualDeliveredTarget;
      if (messageId) { acknowledged.set(messageId, 'primary'); indexOncall(messageId, body); }
      if (messageId && groupContextAuthorOrigin) await observeAcknowledgedGroupPublication(ds.larkAppId, {
        message_id: messageId, chat_id: ds.chatId, root_id: sessionAnchorId(ds), msg_type: 'interactive', body: { content: body },
      }, groupContextAuthorOrigin);
      return messageId;
    },
    patch: async (messageId, card) => {
      card = stripReplyFooterSessionNameUnlessHome(card);
      card = prepareLocalAddressContent(card, 'interactive', localAddressContextForBot(ds.larkAppId, ds.workingDir ?? ds.session.workingDir));
      await patchReplyCardWithAuditRedaction(ds.larkAppId, card, `${event.kind} turn=${turnId.substring(0, 8)}`,
        body => patchPublishedGroupCard(ds.larkAppId, ds.chatId, messageId, body, sessionAnchorId(ds),
          groupContextAuthorOrigin, beforeEffect, progressRateLimitOpts));
      acknowledged.set(messageId, 'primary'); indexOncall(messageId, card);
    },
    isWithdrawn: error => error instanceof MessageWithdrawnError,
    forceVisible: options.forceVisible || ds.cotForced,
    forcePatch: event.kind === 'next_step_sent',
    render: (record: import('../services/turn-reply-card.js').TurnReplyCardRecord) => {
      const cfg = getBot(ds.larkAppId).config;
      const presentation = replyCardPresentation(cfg, ds.chatId);
      const cli = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? cfg.cliId;
      const planSinceMs = codexPlanStart(ds, cli, key);
      const execution = typeof planSinceMs === 'number' && !ds.session.headless && !ds.adoptedFrom && !ds.session.adoptedFrom
        ? ds.replyExecutionStarts?.get(JSON.stringify([turnId, key.dispatchAttempt ?? null])) : undefined;
      // A retry can reuse the same turn id. Only the exact live attempt may read
      // the session-wide checklist; an older card keeps its own published/latest
      // pending checklist instead of borrowing the retry's.
      const sameLiveAttempt = ds.currentTurnId === turnId
        && key.dispatchAttempt === replyCardDispatchAttempt(ds, turnId);
      const keepProgress = options.settledEarlier && !sameLiveAttempt;
      const taskProgress = keepProgress ? undefined : readRenderableSessionTaskProgress({
        larkAppId: ds.larkAppId,
        sessionId: ds.session.sessionId,
        chatId: ds.session.chatId ?? ds.chatId,
        rootMessageId: ds.session.rootMessageId,
        cliId: cli,
        cliSessionId: ds.session.cliSessionId,
        cwd: ds.workingDir ?? ds.session.workingDir,
        fresh: event.kind === 'final' || event.kind === 'terminal',
        turnReceivedAtMs: ds.turnReceivedAtMs?.get(turnId),
        planSinceMs,
        turnStartedAtMs: replyCardTurnStartedAtMs(record),
      });
      const locale = localeForBot(ds.larkAppId);
      const thinkingUpdate = ds.lastThinkingUpdate;
      const liveAttemptMatch = !execution?.completed
        && thinkingUpdate?.turnId === turnId
        && (thinkingUpdate.dispatchAttempt ?? null) === (key.dispatchAttempt ?? null)
        && thinkingUpdate.workerGeneration === ds.workerGeneration;
      const thought = liveAttemptMatch && cotThinkingEnabled(ds)
        ? boundThoughtHeading(thinkingUpdate!.heading) : undefined;
      const liveActivity = liveAttemptMatch ? thinkingUpdate!.liveActivity : undefined;
      const built = buildTurnReplyCard(record, {
        ...presentation, locale, workingDir: ds.workingDir,
        executionLine: cli === 'codex-app' && record.phase === 'working' && !record.finalCard
          ? codexAppExecutionLine(ds, locale, record) : undefined,
        showProcess: options.forceVisible || ds.cotForced || presentation.showProcess,
        showLiveUsage: normalizeUsageDisplay(cfg) === 'streaming',
        canStop: presentation.canStop && ds.initConfig?.codexRpcInput !== true
          && (cli !== 'remote-runner' || remoteReplyCardCanStop(ds)),
        toolActivity: execution?.completed ? undefined : execution?.toolActivity,
        toolDetail: execution?.completed ? undefined : execution?.toolActivityDetail,
        toolActivityId: execution?.completed ? undefined : execution?.toolActivityId,
        activityStage: execution?.completed ? undefined : execution?.stage,
        thought,
        liveActivity,
        recentTools: execution?.completed ? undefined : execution?.recentTools,
        codexSummary: supportsTaskSummary(cli) && isBotTaskProgressEnabled(ds.larkAppId)
          && !ds.session.hiddenThinkingTurns?.includes(turnId),
        ...(taskProgress ? { taskProgress } : {}),
      });
      const raw = keepProgress
        ? keepPublishedTaskProgress(built, record.taskProgressSourceCard ?? record.lastCard)
        : built;
      // A failed final can be published before its ordered terminal has recorded
      // lastFailedTurn. Later terminal refreshes re-read that exact session/turn
      // record here, without persisting a second copy in the card store.
      const withFailedPrompt = record.finalCard ? appendFailedPromptActions(raw, {
        cliId: ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? cfg.cliId,
        record: ds.session.lastFailedTurn, turnId: record.turnId,
        rootId: record.rootId, sessionId: record.sessionId, locale: localeForBot(ds.larkAppId),
        localOwnedSession: !ds.session.headless && !replyCardSandboxBlocked(ds)
          && !hasProtectedSessionMutationOwnership(ds) && !isSharedAdoptSession(ds)
          && !isRemoteBackendSession(ds) && !ds.adoptedFrom && !ds.initConfig?.adoptMode,
      }) : raw;
      return prepareLocalAddressContent(attachOncallGroupButton(withFailedPrompt, cfg.oncallGroup, ds.chatId, ds.chatType, {
        appId: ds.larkAppId, sessionId: session.sessionId, questionId: turnId,
        phase: record.finalCard || replyCardIsTerminal(record) ? 'final' : 'first', nativeLink: nativeOncallLink, messageId: record.messageId, privateIntake,
      }), 'interactive', localAddressContextForBot(ds.larkAppId, ds.workingDir ?? ds.session.workingDir));
    },
    sendOverflow: async (text: string, uuid: string) => {
      text = sanitizeLocalAddressText(text, localAddressContextForBot(ds.larkAppId, ds.workingDir ?? ds.session.workingDir));
      const file = join(store.directory, `${store.id(key)}-reply.md`);
      atomicWriteFileSync(file, text, { mode: 0o600, followTargetSymlink: false });
      const fileKey = await uploadFile(ds.larkAppId, file, { beforeWrite: beforeEffect });
      beforeEffect();
      const content = JSON.stringify({ file_key: fileKey });
      const messageId = await send(content, 'file', uuid, beforeEffect);
      if (messageId) acknowledged.set(messageId, 'attachment');
      if (messageId && groupContextAuthorOrigin) await observeAcknowledgedGroupPublication(ds.larkAppId, {
        message_id: messageId, chat_id: ds.chatId, root_id: sessionAnchorId(ds), msg_type: 'file', body: { content },
      }, groupContextAuthorOrigin);
      return messageId;
    },
  } satisfies import('../services/turn-reply-card.js').TurnReplyCardTransport;
  // A persisted final PATCH is unresolved until a provider acknowledgement. Carry
  // that uncertainty into a later process instead of letting a clean permanent
  // refusal on retry erase an earlier possibly-committed answer.
  const initialRecord = store.read(key);
  let hadUncertainPriorAttempt = initialRecord?.pendingPatch?.final === true
    || initialRecord?.finalPatchMayHaveCommitted === true;
  for (let attempt = 0; ; attempt++) {
    try {
      // A model card already accepted for this turn keeps its own link fields
      // when the card is rendered again, even if the bot turned
      // hideLocalAddresses on since; otherwise the turn could never settle.
      const delivered = await replayVettedBody([store.read(key)?.finalCard, event.kind === 'final' ? event.card : undefined],
        'interactive', () => store.update(key, event, transport));
      const complete = event.kind === 'final' && event.source === 'bridge'
        && delivered.record.finalSource === 'bridge' && delivered.record.finalText === event.text
        && delivered.record.finalDelivered && !!delivered.messageId
        && acknowledged.get(delivered.messageId) === 'primary'
        && (!delivered.record.overflowMessageId || acknowledged.get(delivered.record.overflowMessageId) === 'attachment');
      if (complete) {
        publication({
          status: 'available', format: 'markdown', content: delivered.record.finalText!,
          source: 'transcript',
        }, 'delivered');
      } else {
        const reason = delivered.record.finalSource === 'explicit' ? 'explicit_publication_unproven' : 'publication_unproven';
        publication({ status: 'unavailable', reason },
          acknowledged.size ? 'partial' : 'unknown', reason);
      }
      scheduleSettledReplyCardProcess(key, delivered.record);
      return delivered;
    }
    catch (error) {
      // 实时进度更新遇到飞书 429 / 熔断冷却时立刻让出卡片锁，由进度自身的退避定时器接管，避免拖住最终答复。
      if (liveProgress && isLarkRateLimitOrCooldownError(error)) throw error;
      publication({ status: 'unavailable', reason: 'delivery_unknown' },
        acknowledged.size ? 'partial' : 'unknown', 'delivery_unknown');
      // Re-read after the publication lock: another writer may have installed an
      // unresolved final PATCH after our pre-lock snapshot. Re-rendering keeps that
      // fact in finalPatchMayHaveCommitted even when the old body is discarded.
      const persistedUncertain = store.read(key)?.finalPatchMayHaveCommitted === true;
      if (cardAttemptFailureMayHaveCommitted(error)) {
        hadUncertainPriorAttempt = true;
      }
      if (hadUncertainPriorAttempt || persistedUncertain) {
        markErrorWithPriorUncertainCardAttempt(error);
      }
      // 内容安全审计、本机跳转地址、确定的卡片内容拒收，以及超过编辑期限的
      // 230031 都不会因原样重试而恢复；若曾有不确定前次，上面的标记仍会阻止换通道。
      if (attempt >= 2 || error instanceof MessageWithdrawnError || isMessageUpdateExpiredError(error)
        || isLarkContentAuditError(error) || error instanceof LocalAddressOutboundError
        || isNonRetryableReplyCardContentError(error) || store.read(key)?.withdrawn) throw error;
      await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 800 : 2000));
      beforeEffect();
    }
  }
}

/** Publish a preparation sub-stage (worktree / CLI startup) to the exact
 * turn's unified card. Cosmetic and best-effort: a missing/legacy card or a
 * Lark error must never block the actual spawn. Returns whether a card update
 * was visibly delivered, so callers can suppress a redundant text notice. */
export async function updateTurnReplyPreparationStage(
  ds: DaemonSession,
  turnId: string | undefined,
  stage: ReplyCardStage,
  anchor: string,
): Promise<boolean> {
  if (!turnId) return false;
  try {
    const replyAnchor = anchor.startsWith('om_') ? anchor : sessionAnchorId(ds);
    const send: ReplyCardSender = async (content, msgType, uuid, beforeWrite, sendOpts) => {
      if (replyAnchor.startsWith('om_')) {
        return replyMessage(ds.larkAppId, replyAnchor, content, msgType, true, uuid, undefined, { beforeWrite, ...sendOpts });
      }
      return sendMessage(ds.larkAppId, ds.chatId || anchor, content, msgType, uuid, undefined, { beforeWrite, ...sendOpts });
    };
    const delivered = await updateTurnReplyCard(ds, turnId, { kind: 'stage', stage }, send, {
      dispatchAttempt: replyCardDispatchAttempt(ds, turnId),
    });
    return delivered?.delivered === true;
  } catch (error) {
    logger.debug(`[reply-card] preparation stage ${stage} skipped: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Terminalize a preparation-stage card when session startup is refused before
 *  any worker exists (for example an auto-worktree fail-closed policy). Without
 *  this the card stays visually "preparing" forever because no worker terminal
 *  will ever arrive. Best-effort; returns whether the card was updated. */
export async function settleTurnReplyPreparationStage(
  ds: DaemonSession,
  turnId: string | undefined,
  anchor: string,
  notice: string,
  options: { phase?: 'failed' | 'ambiguous' | 'cancelled'; owns?: () => boolean; existingOnly?: boolean } = {},
): Promise<boolean> {
  if (!turnId || !notice.trim()) return false;
  try {
    if (options.existingOnly) {
      const store = new TurnReplyCardStore(config.session.dataDir);
      const existing = store.read(replyCardKey(ds, turnId, replyCardDispatchAttempt(ds, turnId)))
        ?? store.read(replyCardKey(ds, turnId));
      if (!existing?.messageId && !existing?.pendingCreate) return false;
    }
    const replyAnchor = anchor.startsWith('om_') ? anchor : sessionAnchorId(ds);
    const send: ReplyCardSender = async (content, msgType, uuid, beforeWrite, sendOpts) => {
      if (replyAnchor.startsWith('om_')) {
        return replyMessage(ds.larkAppId, replyAnchor, content, msgType, true, uuid, undefined, { beforeWrite, ...sendOpts });
      }
      return sendMessage(ds.larkAppId, ds.chatId || anchor, content, msgType, uuid, undefined, { beforeWrite, ...sendOpts });
    };
    const delivered = await updateTurnReplyCard(ds, turnId, {
      kind: 'terminal', phase: options.phase ?? 'failed', notice,
    }, send, {
      dispatchAttempt: replyCardDispatchAttempt(ds, turnId),
      owns: options.owns,
    });
    return delivered?.delivered === true;
  } catch (error) {
    logger.debug(`[reply-card] preparation stage terminal skipped: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

type ToolsUpdate = { turnId: string; dispatchAttempt?: number; entries: import('../types.js').CotEntry[] };
type PendingTools = {
  msg: ToolsUpdate;
  send: ReplyCardSender;
  owns: () => boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Captured at queue time against the exact turn key. The releasing
   *  `screen_update` can clear `ds.cotHeldForBackground` BEFORE this 1200ms
   *  debounce flushes: reading the hold only at flush time would make a
   *  completed unified card reject the last batch of folded background
   *  progress. Sticky for the pending entry's lifetime. */
  allowWhileTerminalAtQueue?: boolean;
  /** Waiting on a rate-limit/cooldown backoff rather than the initial debounce. */
  rateLimited?: boolean;
};
type ToolRateLimitState = {
  streak: number;
  backoffUntilMs: number;
  /** Incremented whenever final/terminal/retirement supersedes live progress. */
  generation: number;
};
const pendingTools = new WeakMap<DaemonSession, Map<string, PendingTools>>();
const toolFlushes = new WeakMap<DaemonSession, Map<string, Promise<void>>>();
const toolRateLimits = new WeakMap<DaemonSession, Map<string, ToolRateLimitState>>();
// Sessions owning queued/in-flight tool flushes. WeakMaps are not enumerable, so
// without this registry test teardown cannot reach timers queued by an earlier
// test case whose ds local variable is already out of scope.
const trackedToolSessions = new Set<DaemonSession>();

function getToolRateLimitState(ds: DaemonSession, key: string): ToolRateLimitState {
  let map = toolRateLimits.get(ds);
  if (!map) { map = new Map(); toolRateLimits.set(ds, map); }
  let state = map.get(key);
  if (!state) { state = { streak: 0, backoffUntilMs: 0, generation: 0 }; map.set(key, state); }
  return state;
}

function isTurnReplyToolsRateLimited(ds: DaemonSession, turnId: string, dispatchAttempt?: number): boolean {
  const key = `${turnId}:${dispatchAttempt ?? ''}`;
  const pending = pendingTools.get(ds)?.get(key);
  if (pending?.rateLimited) return true;
  const rl = toolRateLimits.get(ds)?.get(key);
  return !!rl && rl.backoffUntilMs > Date.now();
}

function untrackToolSessionIfIdle(ds: DaemonSession): void {
  if (!pendingTools.get(ds)?.size && !toolFlushes.get(ds)?.size) trackedToolSessions.delete(ds);
}

/** Test-only: cancel every queued tools flush and await in-flight ones.
 *  After this resolves, no reply-card timer or flush can write into a data dir
 *  that the test is about to remove or that belongs to the next test. */
export async function __testOnlyDrainTurnReplyTools(): Promise<void> {
  // Loop to a fixed point: awaiting an in-flight flush could in principle run
  // handlers that queue again, so one pass must not claim the contract early.
  while (trackedToolSessions.size) {
    for (const ds of [...trackedToolSessions]) {
      const rlMap = toolRateLimits.get(ds);
      if (rlMap) {
        for (const state of rlMap.values()) {
          state.generation += 1;
          state.streak = 0;
          state.backoffUntilMs = 0;
        }
        rlMap.clear();
      }
      const pending = pendingTools.get(ds);
      if (pending) {
        for (const next of pending.values()) {
          if (next.timer) clearTimeout(next.timer);
        }
        pending.clear();
      }
      await Promise.allSettled([...(toolFlushes.get(ds)?.values() ?? [])]);
      trackedToolSessions.delete(ds);
    }
  }
}

function armPendingToolsTimer(
  ds: DaemonSession,
  entry: PendingTools,
  delayMs: number,
): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    void flushTurnReplyTools(ds, entry.msg.turnId, entry.msg.dispatchAttempt).catch(error => {
      logger.warn(`[reply-card] tool update failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, Math.max(0, delayMs));
  entry.timer.unref();
}

export function queueTurnReplyTools(ds: DaemonSession, msg: ToolsUpdate, send: ReplyCardSender, owns: () => boolean): void {
  let pending = pendingTools.get(ds);
  if (!pending) { pending = new Map(); pendingTools.set(ds, pending); }
  const key = `${msg.turnId}:${msg.dispatchAttempt ?? ''}`;
  // Snapshot the hold at EVERY enqueue against the exact turn key. A hold can
  // be established between two batches merged into this same pending entry:
  // keeping only the first batch's verdict would drop the later batch's
  // progress once the release frame clears the live hold before the debounce
  // fires. OR-ing the current match makes any batch observed while armed stick
  // for the entry's lifetime; a release frame racing the 1200ms timer cannot
  // retroactively strip it.
  const holdMatchesNow = ds.cotHeldForBackground?.turnId === msg.turnId
    && ds.cotHeldForBackground.dispatchAttempt === msg.dispatchAttempt;
  const existing = pending.get(key);
  if (existing) {
    existing.msg = msg;
    existing.send = send;
    existing.owns = owns;
    existing.allowWhileTerminalAtQueue = existing.allowWhileTerminalAtQueue === true || holdMatchesNow;
    return;
  }
  const rl = toolRateLimits.get(ds)?.get(key);
  const backoffRemaining = rl ? Math.max(0, rl.backoffUntilMs - Date.now()) : 0;
  const next: PendingTools = {
    msg,
    send,
    owns,
    allowWhileTerminalAtQueue: holdMatchesNow,
    ...(backoffRemaining > 0 ? { rateLimited: true } : {}),
  };
  pending.set(key, next);
  trackedToolSessions.add(ds);
  armPendingToolsTimer(ds, next, Math.max(TOOLS_DEBOUNCE_MS, backoffRemaining));
}

function buildPendingToolsPayload(
  ds: DaemonSession,
  next: PendingTools,
  turnId: string,
  dispatchAttempt?: number,
) {
  const cfg = getBot(ds.larkAppId).config;
  const visible = ds.cotForced || replyCardPresentation(cfg, ds.chatId).showProcess;
  // OR of the queue-time snapshot and the live hold: the snapshot covers a
  // release frame that won the race against this debounce, while the live read
  // still admits holds established after the first batch was enqueued.
  const allowWhileTerminal = next.allowWhileTerminalAtQueue === true
    || (ds.cotHeldForBackground?.turnId === turnId
      && ds.cotHeldForBackground.dispatchAttempt === dispatchAttempt);
  return {
    tools: visible ? publicReplyCardTools(next.msg.entries, cfg.thinkingCardToolResult !== false) : [],
    activity: visible
      ? publicReplyCardActivity(
          next.msg.entries,
          cfg.cotShowThinking !== false,
          !ds.session.adoptedFrom && !ds.initConfig?.adoptMode,
        )
      : [],
    allowWhileTerminal,
  };
}

/** Cancel any pending/backed-off progress timer for this turn, wait for any
 *  progress HTTP request actually on the wire (never aborting it so Lark cannot
 *  apply it out of order after the final card), and persist any buffered tool
 *  history directly into the durable card record without issuing a stale working
 *  PATCH. Called before final / terminal updates. */
export async function settlePendingTurnReplyTools(
  ds: DaemonSession,
  turnId: string,
  dispatchAttempt?: number,
  options: { skipAbsorb?: boolean } = {},
): Promise<void> {
  const key = `${turnId}:${dispatchAttempt ?? ''}`;
  const rl = getToolRateLimitState(ds, key);
  rl.generation += 1;
  rl.streak = 0;
  rl.backoffUntilMs = 0;
  // The turn is settling; drop its per-turn backoff state so a long-lived
  // session does not retain one entry per turn. Any in-flight flush keeps its
  // own `rl` reference and is invalidated by the generation bump above.
  toolRateLimits.get(ds)?.delete(key);

  const takePending = (): PendingTools | undefined => {
    const pending = pendingTools.get(ds);
    const entry = pending?.get(key);
    if (!entry) return undefined;
    if (entry.timer) clearTimeout(entry.timer);
    pending!.delete(key);
    return entry;
  };

  let latest = takePending();
  const inflight = toolFlushes.get(ds)?.get(key);
  if (inflight) await inflight.catch(() => undefined);
  const afterInflight = takePending();
  if (afterInflight) {
    afterInflight.allowWhileTerminalAtQueue =
      afterInflight.allowWhileTerminalAtQueue === true || latest?.allowWhileTerminalAtQueue === true;
    latest = afterInflight;
  }
  untrackToolSessionIfIdle(ds);

  if (!latest || options.skipAbsorb || !latest.owns() || ds.session.status === 'closed') return;
  try {
    const cfg = getBot(ds.larkAppId).config;
    if (cfg.apiOnly || isSilentScheduledTurn(ds, turnId)) return;
    const payload = buildPendingToolsPayload(ds, latest, turnId, dispatchAttempt);
    const session = ds.session;
    const chatId = ds.chatId;
    const anchor = sessionAnchorId(ds);
    await new TurnReplyCardStore(config.session.dataDir).absorbPendingTools(
      replyCardKey(ds, turnId, dispatchAttempt),
      payload,
      () => {
        if (ds.session !== session || session.status === 'closed' || !latest!.owns()
          || ds.chatId !== chatId || sessionAnchorId(ds) !== anchor
          || getBot(ds.larkAppId).config.apiOnly || isSilentScheduledTurn(ds, turnId)) {
          throw new Error('Reply-card turn no longer owns delivery');
        }
      },
    );
  } catch (error) {
    logger.debug(`[reply-card] pending tools absorb skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function flushTurnReplyTools(ds: DaemonSession, turnId: string, dispatchAttempt?: number): Promise<void> {
  const key = `${turnId}:${dispatchAttempt ?? ''}`;
  const inflight = toolFlushes.get(ds)?.get(key);
  // The previous publisher reports its own error. A replacement worker's
  // pending snapshot must still flush when that older publisher loses ownership.
  if (inflight) await inflight.catch(() => undefined);
  const pending = pendingTools.get(ds);
  const next = pending?.get(key);
  if (!next) {
    untrackToolSessionIfIdle(ds);
    return;
  }
  const rl = getToolRateLimitState(ds, key);
  const now = Date.now();
  // Never bypass an active rate-limit backoff window early; the armed timer
  // will send the latest coalesced snapshot once the window expires (or a
  // final/terminal update will cancel the timer and absorb the tools locally).
  if (next.rateLimited && rl.backoffUntilMs > now) {
    if (!next.timer) armPendingToolsTimer(ds, next, rl.backoffUntilMs - now);
    return;
  }
  clearTimeout(next.timer);
  next.timer = undefined;
  pending!.delete(key);

  const payload = buildPendingToolsPayload(ds, next, turnId, dispatchAttempt);
  // If this was a rate-limit retry and another writer (e.g. `botmux send
  // --response-kind final`) already delivered the final or settled the card,
  // drop the stale progress retry quietly instead of churning the finalized card.
  if (next.rateLimited && !payload.allowWhileTerminal) {
    try {
      const existing = new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, turnId, dispatchAttempt));
      if (existing && (existing.finalDelivered || replyCardIsTerminal(existing) || existing.withdrawn)) {
        rl.streak = 0;
        rl.backoffUntilMs = 0;
        untrackToolSessionIfIdle(ds);
        return;
      }
    } catch { /* proceed through normal store path */ }
  }

  const capturedGen = rl.generation;
  const work = (async () => {
    try {
      await updateTurnReplyCard(ds, turnId, {
        kind: 'tools',
        tools: payload.tools,
        activity: payload.activity,
        ...(payload.allowWhileTerminal ? { allowWhileTerminal: true } : {}),
      }, next.send, { dispatchAttempt, owns: next.owns });
      if (rl.generation === capturedGen) {
        rl.streak = 0;
        rl.backoffUntilMs = 0;
      }
    } catch (error) {
      if (!isLarkRateLimitOrCooldownError(error)) throw error;
      if (rl.generation !== capturedGen || !next.owns() || ds.session.status === 'closed') return;
      try {
        const current = new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, turnId, dispatchAttempt));
        if (current && (current.withdrawn || ((current.finalDelivered || replyCardIsTerminal(current)) && !payload.allowWhileTerminal))) {
          rl.streak = 0;
          rl.backoffUntilMs = 0;
          return;
        }
      } catch { /* fall through to backoff scheduling */ }
      rl.streak += 1;
      const delayMs = computeLarkProgressRateLimitBackoffMs(error, rl.streak);
      rl.backoffUntilMs = Date.now() + delayMs;
      let pendingMap = pendingTools.get(ds);
      if (!pendingMap) { pendingMap = new Map(); pendingTools.set(ds, pendingMap); }
      const newer = pendingMap.get(key);
      if (newer) {
        newer.allowWhileTerminalAtQueue =
          newer.allowWhileTerminalAtQueue === true || next.allowWhileTerminalAtQueue === true;
        newer.rateLimited = true;
        armPendingToolsTimer(ds, newer, delayMs);
      } else {
        const retryEntry: PendingTools = {
          msg: next.msg,
          send: next.send,
          owns: next.owns,
          allowWhileTerminalAtQueue: next.allowWhileTerminalAtQueue,
          rateLimited: true,
        };
        pendingMap.set(key, retryEntry);
        trackedToolSessions.add(ds);
        armPendingToolsTimer(ds, retryEntry, delayMs);
      }
      logger.debug(`[reply-card] tool progress rate-limited; backing off ${delayMs}ms (turn=${turnId.substring(0, 8)}, streak=${rl.streak})`);
    }
  })();
  let running = toolFlushes.get(ds);
  if (!running) { running = new Map(); toolFlushes.set(ds, running); }
  running.set(key, work);
  try { await work; } finally {
    if (running.get(key) === work) running.delete(key);
    untrackToolSessionIfIdle(ds);
  }
}

/** Fail-closed presentation for an empty completed turn. Both terminal paths
 *  (the live worker handler and replayed-history settlement) must apply the
 *  same rule: when the IM sink required an answer and the send ledger has no
 *  final, `nothing_to_send` / `empty_answer` settles the card as failed rather
 *  than styling a missing required reply as deliberate silence. The answer
 *  probe is lazy (short-circuited), so failed/cancelled terminals and
 *  non-required turns never touch the send ledger. */
export function cardTerminalForRequiredReply<
  M extends {
    status: 'completed' | 'failed' | 'cancelled' | 'ambiguous';
    outputDisposition?: 'nothing_to_send' | 'empty_answer' | 'boundary_unobserved' | 'explicit_final_delivered' | 'scheduled_wait';
  },
>(msg: M, answerRequired: boolean, isAnswered: () => boolean): M {
  if (answerRequired && msg.status === 'completed'
    && (msg.outputDisposition === 'nothing_to_send' || msg.outputDisposition === 'empty_answer')
    && !isAnswered()) {
    return { ...msg, status: 'failed' };
  }
  return msg;
}

/** Safe read of the durable output sink for a replayed historical event. The
 *  journal is durable state read before deliver()/ACK, so a read failure must
 *  surface as "no provable sink" (the terminal then keeps its status) rather
 *  than throw and block event acknowledgement. */
export function readHistoricalSink(
  journal: { sink: (sessionId: string, turnId: string) => OutputSink | undefined } | undefined,
  sessionId: string, turnId: string,
): OutputSink | undefined {
  if (!journal) return undefined;
  try {
    return journal.sink(sessionId, turnId);
  } catch (error) {
    logger.warn(`historical reply-card terminal: output sink unreadable: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** Decision for a terminal replayed from history after a restart. The durable
 *  delivery journal is the only source of the original answer requirement on
 *  that path, and the send ledger proves whether the final was delivered. A
 *  missing or non-IM sink, or a terminal that cannot be silence-shaped, means
 *  no ledger evidence is needed and the probe is never invoked. When the probe
 *  runs but throws (for example a corrupted ledger file), the error is
 *  contained in this presentation-only helper: the event keeps its delivery
 *  and acknowledgement path, and the turn fails closed as unanswered. */
export function cardTerminalForHistoricalReply<
  M extends {
    status: 'completed' | 'failed' | 'cancelled' | 'ambiguous';
    outputDisposition?: 'nothing_to_send' | 'empty_answer' | 'boundary_unobserved' | 'explicit_final_delivered' | 'scheduled_wait';
  },
>(msg: M, sink: OutputSink | undefined, readFinalMessageId: () => string | undefined): M {
  const answerRequired = sink?.kind === 'im' && sink.answerRequired === true;
  if (!answerRequired || msg.status !== 'completed'
    || (msg.outputDisposition !== 'nothing_to_send' && msg.outputDisposition !== 'empty_answer')) {
    return msg;
  }
  let answered = false;
  try {
    answered = !!readFinalMessageId();
  } catch (error) {
    logger.warn(`historical reply-card terminal: send-ledger evidence unreadable, failing closed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return cardTerminalForRequiredReply(msg, true, () => answered);
}

/** An admitted terminal updates its exact turn's reply card without changing
 * runtime state. Callers settle the turn's CoT stream synchronously themselves:
 * it must not wait on this card's network PATCH. */
export async function settleTurnReplyCardTerminal(
  ds: DaemonSession, msg: { turnId: string; dispatchAttempt?: number; status: 'completed' | 'failed' | 'cancelled' | 'ambiguous'; errorCode?: string; durationMs?: number; completedAtMs?: number;
    outputDisposition?: 'nothing_to_send' | 'empty_answer' | 'boundary_unobserved' | 'explicit_final_delivered' | 'scheduled_wait';
    unprocessedQueuedCount?: number;
    hasSameConversationFollowUp?: boolean;
    inactivity?: { idleMs: number; lastStage?: string } },
  send: ReplyCardSender, owns: () => boolean,
): Promise<void> {
  if (!owns() || replyCardModeFor(ds, msg.turnId) === 'legacy') return;
  await settlePendingTurnReplyTools(ds, msg.turnId, msg.dispatchAttempt);
  const store = new TurnReplyCardStore(config.session.dataDir);
  // Progress evidence is attempt-specific. Never borrow the unattempted card:
  // doing so would mark a retry with no output as having delivered progress.
  const prior = store.read(replyCardKey(ds, msg.turnId, msg.dispatchAttempt));
  const ownFinalAlreadyDelivered = (prior?.finalDelivered === true && prior.failureFinal !== true)
    || prior?.externalFinal === true;
  let progressDelivered = prior?.progress.some(text => text.trim().length > 0) === true;
  if (!progressDelivered) {
    try {
      progressDelivered = hasProgressBridgeReplyMarker({
        dataDir: config.session.dataDir,
        sessionId: ds.session.sessionId,
        turnId: msg.turnId,
        ...(msg.dispatchAttempt !== undefined ? { dispatchAttempt: msg.dispatchAttempt } : {}),
      });
    } catch { /* unreadable journal = no positive progress evidence */ }
  }
  const locale = localeForBot(ds.larkAppId);
  const inactivityNotice = msg.errorCode === 'turn_inactivity_timeout'
    ? tr('worker.turn_inactivity.terminal_notice', {
        secs: String(Math.max(1, Math.round((msg.inactivity?.idleMs ?? 0) / 1000))),
        stage: turnInactivityStageLabel(msg.inactivity?.lastStage, locale),
      }, locale)
    : undefined;
  // Display-only mapping: an ambiguous terminal superseded by newer input
  // renders as superseded only when the turn's own conversation has a live or
  // completed follow-up (or when an own final was already delivered); otherwise
  // it stays `ambiguous` so the original requester is notified in place.
  const isSupersededCode = isSupersededByNewerInputFailure({
    status: msg.status,
    ...(msg.errorCode !== undefined ? { errorCode: msg.errorCode } : {}),
  });
  const phase = ownFinalAlreadyDelivered && isSupersededCode
    ? 'completed'
    : isSupersededByNewerInputFailure({
        status: msg.status,
        ...(msg.errorCode !== undefined ? { errorCode: msg.errorCode } : {}),
        ...(msg.hasSameConversationFollowUp !== undefined
          ? { hasSameConversationFollowUp: msg.hasSameConversationFollowUp }
          : {}),
      }) ? 'superseded' : msg.status;
  await updateTurnReplyCard(ds, msg.turnId, {
    kind: 'terminal', phase, durationMs: msg.durationMs, completedAtMs: msg.completedAtMs,
    progressDelivered,
    ...(inactivityNotice && phase !== 'superseded' ? { notice: inactivityNotice } : {}),
    ...(msg.outputDisposition === 'nothing_to_send' ? { silent: true } : {}),
    ...(phase !== 'superseded' && msg.unprocessedQueuedCount && msg.unprocessedQueuedCount > 0
      ? { unprocessedQueuedCount: msg.unprocessedQueuedCount } : {}),
  }, send, { dispatchAttempt: msg.dispatchAttempt, owns });
}

/** `botmux send` marked an answer on a card that had already settled. That process
 * cannot repaint, and the startup sweep may be days away. The durable mark is the
 * only evidence: without it, or with nothing left to publish, the card stays as is. */
export async function repaintAnsweredReplyCard(
  ds: DaemonSession, msg: { turnId: string; dispatchAttempt?: number }, owns: () => boolean,
): Promise<void> {
  const record = new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, msg.turnId, msg.dispatchAttempt));
  if (!record?.messageId || record.withdrawn || !record.externalFinal || !record.publishPending
    || !replyCardIsTerminal(record)) return;
  await updateTurnReplyCard(ds, msg.turnId, { kind: 'recover', finalDelivery: 'external' },
    async () => { throw new Error('Only an existing reply card may be corrected'); },
    { dispatchAttempt: msg.dispatchAttempt, owns, settledEarlier: true });
}

/** The answer just went out as its own message: turn the card into its receipt. A
 * running turn repaints it at its terminal; one that already ended needs it now. */
export async function closeReplyCardForSeparateAnswer(
  ds: DaemonSession, msg: { turnId: string; dispatchAttempt?: number }, answerMessageId: string, answerText: string | undefined, owns: () => boolean,
): Promise<void> {
  const store = new TurnReplyCardStore(config.session.dataDir);
  const key = replyCardKey(ds, msg.turnId, msg.dispatchAttempt);
  if (!await store.noteExternalFinal(key, ds.chatId, true, answerMessageId, answerText)) return;
  const record = store.read(key);
  if (!record?.messageId || !replyCardIsTerminal(record)) return;
  await updateTurnReplyCard(ds, msg.turnId, { kind: 'recover', finalDelivery: 'external' },
    async () => { throw new Error('Only an existing reply card may become a receipt'); },
    { dispatchAttempt: msg.dispatchAttempt, owns, settledEarlier: true });
}

/** UI retirement never asserts native task failure or changes task settlement. */
export async function retireReplyCardDisplay(
  ds: DaemonSession, msg: { turnId: string; dispatchAttempt?: number; message?: string; silent?: boolean; preserveCot?: boolean;
    phase?: 'completed' | 'failed' | 'cancelled' | 'ambiguous'; durationMs?: number; completedAtMs?: number },
  send: ReplyCardSender, owns: () => boolean,
): Promise<boolean> {
  if (!owns()) return false;
  if (replyCardModeFor(ds, msg.turnId) === 'legacy') {
    if (!msg.preserveCot) finalizeCotMessage(ds, msg.turnId, msg.phase ?? (msg.silent ? 'completed' : 'ambiguous'), msg.dispatchAttempt);
    return false;
  }
  try {
    const existing = msg.silent
      ? new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, msg.turnId, msg.dispatchAttempt))
      : undefined;
    // Match supersede: buffered activity must not create an otherwise empty
    // card for a silent, never-shown display. An existing/uncertain POST still
    // needs its last activity flushed before the display-only close.
    if (!msg.silent || existing?.messageId || existing?.pendingCreate) {
      if (isTurnReplyToolsRateLimited(ds, msg.turnId, msg.dispatchAttempt)) {
        await settlePendingTurnReplyTools(ds, msg.turnId, msg.dispatchAttempt);
      } else {
        await flushTurnReplyTools(ds, msg.turnId, msg.dispatchAttempt).catch(error => {
          // A failed cosmetic PATCH must not prevent persisting the terminal notice.
          logger.warn(`[reply-card] retirement tool flush: ${error.message}`);
        });
      }
    }
    // Silent retirement uses the ordinary publisher: its lock, beforeEffect/
    // owns gate and pendingCreate UUID replay also cover this display-only edge.
    const retired = await updateTurnReplyCard(ds, msg.turnId, {
      kind: 'display_retired',
      ...(msg.message ? { notice: msg.message } : {}),
      silent: msg.silent === true,
      ...(msg.phase ? { phase: msg.phase } : {}),
      ...(msg.durationMs !== undefined ? { durationMs: msg.durationMs } : {}),
      ...(msg.completedAtMs !== undefined ? { completedAtMs: msg.completedAtMs } : {}),
    }, send, { dispatchAttempt: msg.dispatchAttempt, owns });
    if (retired && owns() && ds.replyCardRunningTurnId === msg.turnId) ds.replyCardRunningTurnId = undefined;
    return retired !== undefined;
  } finally {
    if (owns() && !msg.preserveCot) {
      const record = new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, msg.turnId, msg.dispatchAttempt));
      // Silent retirement is a DISPLAY-only close after delivery/an earlier
      // notice; it must not turn that evidence into a native failure assertion.
      // When a failed/non-completed folded turn explicitly passes its phase,
      // preserve that phase for CoT finalization.
      finalizeCotMessage(ds, msg.turnId,
        msg.phase ?? (msg.silent ? 'completed' : record?.finalDelivered && record.phase === 'completed' ? 'completed' : 'ambiguous'),
        msg.dispatchAttempt);
    }
  }
}

/** A confirmed merged input retires the old display, not the native task.
 * Only an already-admitted exact attempt may own a reply card here. */
export async function supersedeTurnReplyCard(
  ds: DaemonSession, msg: Pick<ToolsUpdate, 'turnId' | 'dispatchAttempt'>, send: ReplyCardSender, owns: () => boolean,
): Promise<void> {
  const store = new TurnReplyCardStore(config.session.dataDir);
  const record = store.read(replyCardKey(ds, msg.turnId, msg.dispatchAttempt));
  if (!record) return;
  // Flush an existing display before closing it. For an unshown turn, settle
  // first so buffered activity cannot create an otherwise empty old card.
  if (record.messageId || record.pendingCreate) {
    if (isTurnReplyToolsRateLimited(ds, msg.turnId, msg.dispatchAttempt)) {
      await settlePendingTurnReplyTools(ds, msg.turnId, msg.dispatchAttempt);
    } else {
      await flushTurnReplyTools(ds, msg.turnId, msg.dispatchAttempt).catch(error => {
        logger.warn(`[reply-card] superseded tool flush: ${error.message}`);
      });
    }
  }
  const now = Date.now();
  await updateTurnReplyCard(ds, msg.turnId, {
    kind: 'terminal', phase: 'superseded', completedAtMs: now,
    ...(record.startedAtMs !== undefined ? { durationMs: Math.max(0, now - record.startedAtMs) } : {}),
  }, send, { dispatchAttempt: msg.dispatchAttempt, owns });
  if (owns() && ds.replyCardRunningTurnId === msg.turnId) ds.replyCardRunningTurnId = undefined;
}

/** A turn cut short by another conversation or terminal input has no follow-up
 *  in its own thread. Settle its reply card in place as `ambiguous` (creating
 *  the card at the turn's original reply location if none was shown yet), while
 *  protecting already-delivered finals and already-settled terminals. */
export async function interruptSupersededTurnReplyCard(
  ds: DaemonSession,
  msg: Pick<ToolsUpdate, 'turnId' | 'dispatchAttempt'>,
  send: ReplyCardSender,
  owns: () => boolean,
): Promise<void> {
  if (!owns() || replyCardModeFor(ds, msg.turnId) === 'legacy') return;
  const store = new TurnReplyCardStore(config.session.dataDir);
  const record = store.read(replyCardKey(ds, msg.turnId, msg.dispatchAttempt));
  if (record && (
    (record.finalDelivered === true && record.failureFinal !== true)
    || !!record.finalCard
    || record.externalFinal === true
    || (replyCardIsTerminal(record) && !record.disconnected)
  )) {
    return;
  }
  await settlePendingTurnReplyTools(ds, msg.turnId, msg.dispatchAttempt);
  let progressDelivered = record?.progress.some(text => text.trim().length > 0) === true;
  if (!progressDelivered) {
    try {
      progressDelivered = hasProgressBridgeReplyMarker({
        dataDir: config.session.dataDir,
        sessionId: ds.session.sessionId,
        turnId: msg.turnId,
        ...(msg.dispatchAttempt !== undefined ? { dispatchAttempt: msg.dispatchAttempt } : {}),
      });
    } catch { /* unreadable journal = no positive progress evidence */ }
  }
  const now = Date.now();
  await updateTurnReplyCard(ds, msg.turnId, {
    kind: 'terminal',
    phase: 'ambiguous',
    completedAtMs: now,
    progressDelivered,
    ...(record?.startedAtMs !== undefined ? { durationMs: Math.max(0, now - record.startedAtMs) } : {}),
  }, send, { dispatchAttempt: msg.dispatchAttempt, owns });
  if (owns() && ds.replyCardRunningTurnId === msg.turnId) ds.replyCardRunningTurnId = undefined;
}

/** A disconnected worker does not prove a surviving tmux task completed.
 * Close the visible activity indicator with an honest unknown state, without
 * creating a message in a quiet/recovered session. */
export async function settleTurnReplyCards(ds: DaemonSession): Promise<void> {
  const store = new TurnReplyCardStore(config.session.dataDir);
  for (const [turnId, mode] of modes.get(ds) ?? []) {
    if (mode === 'legacy') continue;
    const record = store.read(replyCardKey(ds, turnId));
    if (!record?.messageId || replyCardIsTerminal(record)) continue;
    await settleDisconnectedReplyCard(store, record, undefined, ds.workingDir ?? ds.session.workingDir);
  }
  ds.replyCardRunningTurnId = undefined;
}

/** Classify durable final evidence for recovery without crossing conversation
 * or card identity. A detoured final cannot complete the source thread, and a
 * separate final message cannot acknowledge an uncertain final on this card. */
export function recoveryFinalDeliveryForRecord(
  record: Pick<TurnReplyCardRecord, 'finalCard' | 'messageId' | 'sessionId' | 'chatId' | 'rootId'>,
  final: TurnSendLedgerRecord['final'],
): 'card' | 'external' | undefined {
  if (!final) return undefined;
  if (final.marker) {
    const marker = {
      ...final.marker,
      messageId: final.messageId,
      sentAtMs: final.sentAtMs ?? final.deliveredAtMs,
      // The ledger row itself is already a final; older marker snapshots may
      // omit responseKind without downgrading that durable fact.
      responseKind: final.marker.responseKind ?? 'final' as const,
    };
    if (!finalBridgeSendMarkerCoversOwnThread({
      sessionId: record.sessionId, chatId: record.chatId, rootMessageId: record.rootId,
    }, marker)) return undefined;
  }
  if (record.finalCard) {
    return final.messageId === record.messageId ? 'card' : undefined;
  }
  return 'external';
}

async function settleDisconnectedReplyCard(store: TurnReplyCardStore, record: import('../services/turn-reply-card.js').TurnReplyCardRecord, beforeMs?: number, workingDir?: string): Promise<void> {
  const beforeEffect = () => {
    if (getBot(record.larkAppId).config.apiOnly) throw new Error('Reply-card transport disabled');
  };
  // The record keeps the agent's raw text; a re-render is model output entering again.
  const localContext = localAddressContextForBot(record.larkAppId, workingDir);
  let finalDelivery: 'card' | 'external' | undefined;
  try {
    const final = new TurnSendLedger(config.session.dataDir).readFinalForAttempt({
      larkAppId: record.larkAppId,
      sessionId: record.sessionId,
      turnId: record.turnId,
      ...(record.dispatchAttempt !== undefined ? { dispatchAttempt: record.dispatchAttempt } : {}),
    });
    finalDelivery = recoveryFinalDeliveryForRecord(record, final);
  } catch { /* unreadable ledger leaves the interrupted state unchanged */ }
  // The accepted model card keeps its link fields on re-render (see updateTurnReplyCard).
  const footerHomeAnchor = replyFooterHomeAnchorForRecord(record);
  await replayVettedBody([record.finalCard], 'interactive', () => store.update(record, { kind: 'recover', beforeMs, ...(finalDelivery ? { finalDelivery } : {}) }, {
    beforeEffect,
    getLiveAsk: getAskSnapshot,
    getDurableAskResult: (ask, messageId) => readExplicitAskCardResult(join(config.session.dataDir, 'explicit-ask-receipts'), ask, messageId),
    send: async () => { throw new Error('Recovery may only update an existing reply card'); },
    // The persisted pendingPatch was vetted before this restart; its footer still
    // follows the actual card destination, not the prepared home anchor.
    patch: (id, card) => {
      const safeCard = stripReplyFooterSessionNameForRecord(record, footerHomeAnchor, card);
      return replayVettedBody(safeCard, 'interactive', () => patchReplyCardWithAuditRedaction(record.larkAppId, safeCard,
        `recover turn=${record.turnId.substring(0, 8)}`, body => patchPublishedGroupCard(record.larkAppId, record.chatId, id, body, record.rootId)));
    },
    sendOverflow: async (text, uuid) => {
      text = sanitizeLocalAddressText(text, localContext);
      const file = join(store.directory, `${store.id(record)}-reply.md`);
      atomicWriteFileSync(file, text, { mode: 0o600, followTargetSymlink: false });
      beforeEffect();
      const fileKey = await uploadFile(record.larkAppId, file, { beforeWrite: beforeEffect });
      beforeEffect();
      const content = JSON.stringify({ file_key: fileKey });
      return record.rootId?.startsWith('om_') && record.rootId !== record.chatId
        ? replyMessage(record.larkAppId, record.rootId, content, 'file', true, uuid, undefined, { beforeWrite: beforeEffect })
        : sendMessage(record.larkAppId, record.chatId, content, 'file', uuid, undefined, { beforeWrite: beforeEffect });
    },
    isWithdrawn: error => error instanceof MessageWithdrawnError,
    render: state => {
      const botCfg = getBot(record.larkAppId).config;
      const sess = (() => { try { return getSession(record.sessionId); } catch { return undefined; } })();
      // A terminal card may read the session-wide checklist only for the latest
      // turn AND the same known attempt. Ordinary legacy rows have neither side's
      // attempt; an attempt-bearing card with no matching latest evidence fails
      // closed to its own published/latest pending checklist after a restart.
      const latestAttempt = sess?.readonlyTaskContinuation?.currentTurnId === record.turnId
        ? sess.readonlyTaskContinuation.currentDispatchAttempt : undefined;
      const keepProgress = replyCardIsTerminal(record)
        && (sess?.lastCliInputTurnId !== record.turnId || record.dispatchAttempt !== latestAttempt);
      const taskProgress = keepProgress ? undefined : readRenderableSessionTaskProgress({
        larkAppId: record.larkAppId,
        sessionId: record.sessionId,
        // Recovery PATCHes the persisted card destination. A later session
        // transfer must not move the ticket query to the new router home.
        chatId: record.chatId,
        rootMessageId: record.rootId,
        cliId: sess?.cliLaunchSnapshot?.cliId ?? sess?.cliId ?? botCfg.cliId,
        cliSessionId: sess?.cliSessionId,
        cwd: sess?.workingDir,
        turnStartedAtMs: replyCardTurnStartedAtMs(record),
      });
      const built = buildTurnReplyCard(state, {
        ...replyCardPresentation(botCfg, record.chatId),
        locale: localeForBot(record.larkAppId), canStop: false,
        ...(taskProgress ? { taskProgress } : {}),
      });
      return prepareLocalAddressContent(keepProgress
        ? keepPublishedTaskProgress(built, state.taskProgressSourceCard ?? state.lastCard)
        : built, 'interactive', localContext);
    },
  }));
}

/** Like the CoT orphan sweep: recover only this bot's previously visible cards. */
/** Without the session row a re-render loses only workspace-relative paths;
 * the policy still replaces paths under known roots. */
function sessionWorkingDir(sessionId: string): string | undefined {
  try { return getSession(sessionId)?.workingDir; } catch { return undefined; }
}

export async function sweepInterruptedReplyCards(larkAppId: string): Promise<void> {
  const store = new TurnReplyCardStore(config.session.dataDir);
  if (!existsSync(store.directory)) return;
  for (const file of readdirSync(store.directory)) {
    if (!/^[0-9a-f]{32}\.json$/.test(file)) continue;
    try {
      const key = JSON.parse(readFileSync(join(store.directory, file), 'utf8')) as TurnReplyCardKey;
      if (key.larkAppId !== larkAppId) continue;
      const record = store.read(key);
      if (!record?.messageId || (record.updatedAtMs ?? record.createdAtMs) >= processStartedAtMs || record.withdrawn
        || (replyCardIsTerminal(record) && record.phase !== 'ambiguous' && !record.pendingPatch && !record.publishPending
          && !(record.asks ?? []).some(entry => entry.runtimeInvalidated))) continue;
      await settleDisconnectedReplyCard(store, record, processStartedAtMs, sessionWorkingDir(record.sessionId));
    } catch (error) {
      logger.warn(`[reply-card] recovery: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// ---- settledReplyCardProcess：已结束轮次的执行过程区到点收起或撤回 ----

const settledProcessTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Test-only: drop every pending delayed settle so a test cannot leak timers into the next one. */
export function __testOnlyClearSettledReplyCardProcessTimers(): void {
  for (const timer of settledProcessTimers.values()) clearTimeout(timer);
  settledProcessTimers.clear();
}

const settledProcessInFlight = new Set<Promise<void>>();

/** Test-only: how many timer-fired settles are still running (the timer callback does not await them). */
export function __testOnlySettledReplyCardProcessInFlight(): number {
  return settledProcessInFlight.size;
}

/**
 * 这张卡算不算 oncall 卡（不收起、不撤回）：当前人工来源（含私聊接待）仍有效，
 * 或这一轮已有成功转交。读持久化状态出错时按 oncall 处理，宁可不动。
 */
function settledProcessOncall(
  cfg: ReturnType<typeof getBot>['config'], key: TurnReplyCardKey,
  record: import('../services/turn-reply-card.js').TurnReplyCardRecord,
): boolean {
  try {
    const privateIntake = new OncallPrivateIntakeStore(config.session.dataDir)
      .find(key.larkAppId, record.chatId, record.rootId);
    if (oncallSourceEnabled(cfg.oncallGroup, { chatId: record.chatId, privateIntake })) return true;
    return new OncallGroupStore(config.session.dataDir).getRequest({ appId: key.larkAppId, sessionId: key.sessionId,
      chatId: record.chatId, messageId: '', questionId: key.turnId, answer: '' })?.status === 'succeeded';
  } catch {
    return true;
  }
}

/** Avoid every oncall-store read for keep and other intrinsically ineligible records. */
function settledReplyCardProcessActionFor(
  key: TurnReplyCardKey, record: import('../services/turn-reply-card.js').TurnReplyCardRecord,
  mode: ReturnType<typeof resolveSettledReplyCardProcess>['mode'], cfg: ReturnType<typeof getBot>['config'],
): SettledReplyCardProcessAction | undefined {
  const action = settledReplyCardProcessAction(record, mode);
  if (!action) return undefined;
  return settledProcessOncall(cfg, key, record) ? undefined : action;
}

/** 立刻按当前配置处理一张卡（资格在存储锁内判定）；配置为 keep、卡不合格都返回 undefined。 */
export async function runSettledReplyCardProcess(
  key: TurnReplyCardKey, scheduledFor?: SettledReplyCardProcessAction,
): Promise<SettledReplyCardProcessAction | undefined> {
  const cfg = getBot(key.larkAppId).config;
  const settings = resolveSettledReplyCardProcess(cfg);
  const { mode } = settings;
  if (mode === 'keep') return undefined;
  const store = new TurnReplyCardStore(config.session.dataDir);
  const record = store.read(key);
  if (!record) return undefined;
  const beforeEffect = () => {
    if (getBot(key.larkAppId).config.apiOnly) throw new Error('Reply-card transport disabled');
  };
  const localContext = localAddressContextForBot(key.larkAppId, sessionWorkingDir(record.sessionId));
  const footerHomeAnchor = replyFooterHomeAnchorForRecord(record);
  // 与恢复路径一致：已被接受的模型卡重绘时保留它的链接字段。
  // 按「撤回」的短延迟排上、到点却不再该撤（答复晚到）：退化判定和剩余时间都在存储锁内按最新记录算，
  // 不在短延迟点收起，按普通延迟的剩余时间重排。
  const result = await replayVettedBody([record.finalCard], 'interactive', () => store.settleProcess(key, mode, {
    beforeEffect, scheduledFor, delayMs: settings.delayMs,
    resolveSettings: () => resolveSettledReplyCardProcess(getBot(key.larkAppId).config),
    oncall: latest => settledProcessOncall(getBot(key.larkAppId).config, key, latest),
    render: state => prepareLocalAddressContent(buildTurnReplyCard(state, {
      ...replyCardPresentation(cfg, record.chatId),
      locale: localeForBot(key.larkAppId), canStop: false, workingDir: sessionWorkingDir(record.sessionId),
      showLiveUsage: normalizeUsageDisplay(cfg) === 'streaming',
    }), 'interactive', localContext),
    patch: (id, card) => {
      const safeCard = stripReplyFooterSessionNameForRecord(record, footerHomeAnchor, card);
      return replayVettedBody(safeCard, 'interactive', () => patchReplyCardWithAuditRedaction(key.larkAppId, safeCard,
        `settle-process turn=${key.turnId.substring(0, 8)}`,
        body => patchPublishedGroupCard(key.larkAppId, record.chatId, id, body, record.rootId)));
    },
    recall: id => deleteMessage(key.larkAppId, id, { beforeWrite: beforeEffect, acceptWithdrawn: true }),
    isWithdrawn: error => error instanceof MessageWithdrawnError,
  }));
  if (typeof result === 'object') {
    scheduleSettledReplyCardProcess(key, result.record, result.deferMs);
    return undefined;
  }
  return result;
}

function runSettledReplyCardProcessLogged(key: TurnReplyCardKey, scheduledFor?: SettledReplyCardProcessAction): Promise<void> {
  return runSettledReplyCardProcess(key, scheduledFor).then(action => {
    if (action) logger.info(`[reply-card] settled process ${action} turn=${key.turnId.substring(0, 8)}`);
  }, error => {
    logger.warn(`[reply-card] settled process: ${error instanceof Error ? error.message : String(error)}`);
  });
}

/** 一张卡正常结束后，按 bots.json 的延迟排一次处理；同一张卡只排一次，到点才读配置和卡的最新状态。 */
export function scheduleSettledReplyCardProcess(
  key: TurnReplyCardKey, record: import('../services/turn-reply-card.js').TurnReplyCardRecord, delayMs?: number,
): void {
  let cfg;
  try { cfg = getBot(key.larkAppId).config; } catch { return; }
  const settings = resolveSettledReplyCardProcess(cfg);
  const action = settledReplyCardProcessActionFor(key, record, settings.mode, cfg);
  if (!action) return;
  const id = new TurnReplyCardStore(config.session.dataDir).id(key);
  if (settledProcessTimers.has(id)) return;
  const timer = setTimeout(() => {
    settledProcessTimers.delete(id);
    const running = runSettledReplyCardProcessLogged(key, action);
    settledProcessInFlight.add(running);
    void running.finally(() => settledProcessInFlight.delete(running));
  }, delayMs ?? settledReplyCardProcessDelayFor(action, settings));
  timer.unref();
  settledProcessTimers.set(id, timer);
}

/**
 * 守护进程重启后补处理：内存里的定时器没了，按落盘记录把「还没到期、或到期不超过 24 小时、还没处理」的卡
 * 重新排上（已到期的立刻串行处理，没到期的排剩余时间）。更早结束的卡保持原样。
 */
export async function sweepSettledReplyCardProcess(larkAppId: string): Promise<void> {
  let cfg;
  try { cfg = getBot(larkAppId).config; } catch { return; }
  const settings = resolveSettledReplyCardProcess(cfg);
  if (settings.mode === 'keep') return;
  const store = new TurnReplyCardStore(config.session.dataDir);
  if (!existsSync(store.directory)) return;
  const now = Date.now();
  for (const file of readdirSync(store.directory)) {
    if (!/^[0-9a-f]{32}\.json$/.test(file)) continue;
    try {
      const key = JSON.parse(readFileSync(join(store.directory, file), 'utf8')) as TurnReplyCardKey;
      if (key.larkAppId !== larkAppId) continue;
      const record = store.read(key);
      const action = record && settledReplyCardProcessActionFor(key, record, settings.mode, cfg);
      if (!record || !action) continue;
      const settledAt = record.completedAtMs ?? record.updatedAtMs ?? record.createdAtMs;
      const remaining = settledAt + settledReplyCardProcessDelayFor(action, settings) - now;
      // 只补「到期不超过 24 小时」的卡：延迟设得比 24 小时长时，还没到期的卡照样按剩余时间排上。
      if (-remaining > SETTLED_REPLY_CARD_PROCESS_CATCH_UP_MS) continue;
      if (remaining > 0) scheduleSettledReplyCardProcess(key, record, remaining);
      else await runSettledReplyCardProcessLogged(key, action);
    } catch (error) {
      logger.warn(`[reply-card] settled process sweep: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
