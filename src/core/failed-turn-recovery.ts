import { authenticationFailureMetadata, observeAuthenticationFailure } from './credential-recovery.js';
import { prepareRecoveryOutcome, recoveryOutcomeStore, replayRecoveryObservations } from './recovery-outcome.js';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { TurnSendLedger } from '../services/turn-send-ledger.js';
import { ProtectedResultStore } from '../services/protected-result-store.js';
import { existingImDeliveryOutput, isCapacityNoticeReceipt } from '../services/im-delivery-recovery.js';
import { outputDeliveryJournal } from '../services/output-delivery-journal.js';
import { assertScheduledReplayAuthority, scheduledSessionRun, settleScheduledSend } from './scheduled-send.js';
import { getScheduleAuthorityRecord, revokeManualRunTurn } from './scheduler.js';
import { recoveryReplyCardHandoff } from './reply-card-turn-start.js';
import type { FailedTurnRecord, TrustedCaller, CliTurnPayload, Session } from '../types.js';
import type { DaemonSession } from './types.js';
import { activeSessionKey } from './types.js';
import * as store from '../services/session-store.js';
import {
  buildFailedTurnRecord,
  failedTurnDirectFailureProofMatches,
  syncFailedTurnDirectFailureProof,
  clearRecoveredRemoteTurnMarker,
} from '../services/failed-turn-retry.js';
import { turnAnswersInChat } from './failed-turn-rewind.js';
import { isAutoCompactSafeComposerRefusal } from './auto-compact.js';
import { canTalk } from '../im/lark/event-dispatcher.js';
import { withBotTurnMutation } from './bot-turn-mutation-gate.js';
import { isRemoteBackendSession } from './persistent-backend.js';
import { hasProtectedSessionMutationOwnership } from './session-mutation-guard.js';
import { beginReplyTargetTurn, frozenReplyContextForTurn, pickTurnReplyTarget } from './reply-target.js';
import { failedTurnCaller, failedTurnCrossChatOrigin } from './failed-turn-caller.js';
import { buildFollowUpCliInput, rememberLastCliInput } from './session-manager.js';
import { advancePendingStreamingCardTurn } from './streaming-card-post-slot.js';
import { prepareHookEnvelopeForReplay } from './prompt-hook-replay.js';
import { parseScheduledTurnId } from './scheduled-turn-id.js';
import { trustedCallerForScheduledTask } from './scheduled-turn-provenance.js';
import { localeForBot } from '../i18n/index.js';
import { logger } from '../utils/logger.js';
import { inheritSessionLaunchConfiguration } from './session-launch-inheritance.js';
import { armSilentScheduledTurn, disarmSilentScheduledTurn, isSilentScheduledTurn } from './silent-schedule-turns.js';
import {
  findActiveBySessionId, closeSessionForBackgroundCleanup, forkWorker, sendWorkerInput,
  getActiveSessionsRegistry, setActiveSessionIfActive, prepareFailedTurnRecoveryIdentity,
} from './worker-pool.js';

export interface FailedTurnRecoveryRequest {
  turnId: string;
  failedAt: string;
  requestId: string;
  mode: 'retry' | 'fresh';
}

/** The request contains only a failure reference and a lifecycle choice. */
export function parseFailedTurnRecoveryRequest(value: unknown): FailedTurnRecoveryRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => !['turnId', 'failedAt', 'requestId', 'mode'].includes(key))) return;
  if (typeof body.turnId !== 'string' || !body.turnId || body.turnId.length > 256
      || typeof body.failedAt !== 'string' || !Number.isFinite(Date.parse(body.failedAt))
      || typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.requestId)
      || (body.mode !== 'retry' && body.mode !== 'fresh')) return;
  return body as unknown as FailedTurnRecoveryRequest;
}

/** Only incoming, daemon-routed IM can cancel a pending recovery. Entries exist
 * only during the transaction, including while the bot's mutation gate waits. */
const pending = new Map<string, { originalTurnId: string; failedTurnId: string; cancelled: boolean }>();
function routeKey(appId: string, anchor: string): string { return `${appId}:${anchor}`; }
function recoveryRoute(ds: DaemonSession): string {
  return routeKey(ds.larkAppId, ds.runtimeRoutingAnchor
    ?? (ds.scope === 'chat' ? ds.chatId : ds.session.rootMessageId));
}
export function noteFailedTurnRecoveryInput(appId: string, anchor: string, messageId: string): void {
  const transaction = pending.get(routeKey(appId, anchor));
  if (transaction && messageId !== transaction.originalTurnId) transaction.cancelled = true;
}

export { failedTurnCaller } from './failed-turn-caller.js';

interface LimitedFailedTurnClearRetryEntry {
  timer: ReturnType<typeof setTimeout>;
  turnId: string;
  failedAt: string;
  worker: DaemonSession['worker'];
  workerGeneration: DaemonSession['workerGeneration'];
  sessionWorkerGeneration: Session['workerGeneration'];
  currentGenerationCompleted: boolean;
}

const limitedFailedTurnClearRetries = new WeakMap<DaemonSession, LimitedFailedTurnClearRetryEntry>();

function cancelLimitedFailedTurnClearRetry(ds: DaemonSession): void {
  const existing = limitedFailedTurnClearRetries.get(ds);
  if (existing) clearTimeout(existing.timer);
  limitedFailedTurnClearRetries.delete(ds);
}

interface LimitedFailedTurnRecordRetryEntry {
  timer: ReturnType<typeof setTimeout>;
  turnId: string;
}

const limitedFailedTurnRecordRetries = new WeakMap<DaemonSession, LimitedFailedTurnRecordRetryEntry>();

function cancelLimitedFailedTurnRecordRetry(ds: DaemonSession): void {
  const existing = limitedFailedTurnRecordRetries.get(ds);
  if (existing) clearTimeout(existing.timer);
  limitedFailedTurnRecordRetries.delete(ds);
}

const MAX_LIMITED_RETRY_ATTEMPTS = 12;

function retryLimitedFailedTurnRecord(ds: DaemonSession, turnId: string): void {
  cancelLimitedFailedTurnRecordRetry(ds);
  const fence = {
    sessionId: ds.session.sessionId,
    worker: ds.worker,
    workerGeneration: ds.workerGeneration,
    sessionWorkerGeneration: ds.session.workerGeneration,
    turnId,
  };
  let delayMs = 500;
  let attempts = 0;
  const schedule = (): void => {
    cancelLimitedFailedTurnRecordRetry(ds);
    const timer = setTimeout(() => {
      if (limitedFailedTurnRecordRetries.get(ds)?.timer !== timer) return;
      limitedFailedTurnRecordRetries.delete(ds);
      if (findActiveBySessionId(fence.sessionId) !== ds
        || ds.session.status !== 'active'
        || ds.worker !== fence.worker
        || ds.workerGeneration !== fence.workerGeneration
        || ds.session.workerGeneration !== fence.sessionWorkerGeneration
        || ds.lastCliInputTurnId !== fence.turnId
        || !ds.usageLimit?.limited
        || ds.terminalIdentityTurnIds?.has(fence.turnId)) {
        return;
      }
      attempts += 1;
      try {
        recordLimitedFailedTurnInternal(ds, fence.turnId, { scheduleRetryOnError: false });
      } catch (err) {
        if (attempts >= MAX_LIMITED_RETRY_ATTEMPTS) {
          logger.warn(`[recovery] limited failed-turn record retry exhausted after ${attempts} attempts: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        logger.warn(`[recovery] limited failed-turn record retry deferred: ${err instanceof Error ? err.message : String(err)}`);
        delayMs = Math.min(delayMs * 2, 30_000);
        schedule();
      }
    }, delayMs);
    timer.unref();
    limitedFailedTurnRecordRetries.set(ds, { timer, turnId });
  };
  schedule();
}

function retryLimitedFailedTurnClear(
  ds: DaemonSession,
  record: FailedTurnRecord,
  authorization?: { currentGenerationCompleted?: boolean },
): void {
  cancelLimitedFailedTurnClearRetry(ds);
  const fence = {
    sessionId: ds.session.sessionId,
    worker: ds.worker,
    workerGeneration: ds.workerGeneration,
    sessionWorkerGeneration: ds.session.workerGeneration,
    lastCliInputTurnId: ds.lastCliInputTurnId,
    turnId: record.turnId,
    failedAt: record.failedAt,
    currentGenerationCompleted: authorization?.currentGenerationCompleted === true,
  };
  let delayMs = 500;
  let attempts = 0;
  const schedule = (): void => {
    cancelLimitedFailedTurnClearRetry(ds);
    const timer = setTimeout(() => {
      if (limitedFailedTurnClearRetries.get(ds)?.timer !== timer) return;
      limitedFailedTurnClearRetries.delete(ds);
      // Six-way fence: active session ownership, worker generation, current
      // input turn, active usageLimit (exempted ONLY for current-generation
      // completed terminal), and exact unclaimed provisional snapshot identity.
      if (findActiveBySessionId(fence.sessionId) !== ds
        || ds.session.status !== 'active'
        || ds.worker !== fence.worker
        || ds.workerGeneration !== fence.workerGeneration
        || ds.session.workerGeneration !== fence.sessionWorkerGeneration
        || ds.lastCliInputTurnId !== fence.lastCliInputTurnId) {
        return;
      }
      if (ds.usageLimit?.limited && !fence.currentGenerationCompleted) {
        return;
      }
      const current = ds.session.lastFailedTurn;
      if (!current?.limitedSnapshot
        || current.recovery
        || current.turnId !== fence.turnId
        || current.failedAt !== fence.failedAt) {
        return;
      }
      attempts += 1;
      delete ds.session.lastFailedTurn;
      try {
        store.updateSession(ds.session);
      } catch (err) {
        ds.session.lastFailedTurn = current;
        if (attempts >= MAX_LIMITED_RETRY_ATTEMPTS) {
          logger.warn(`[recovery] limited failed-turn cleanup retry exhausted after ${attempts} attempts: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        logger.warn(`[recovery] limited failed-turn cleanup retry deferred: ${err instanceof Error ? err.message : String(err)}`);
        delayMs = Math.min(delayMs * 2, 30_000);
        schedule();
      }
    }, delayMs);
    timer.unref();
    limitedFailedTurnClearRetries.set(ds, {
      timer,
      turnId: record.turnId,
      failedAt: record.failedAt,
      worker: fence.worker,
      workerGeneration: fence.workerGeneration,
      sessionWorkerGeneration: fence.sessionWorkerGeneration,
      currentGenerationCompleted: fence.currentGenerationCompleted,
    });
  };
  schedule();
}

const capacityFailureCodes = new Set([
  'rpm_limited', 'tpm_limited', 'rate_limited', 'quota_limited', 'usage_limited',
  'rate_limit_limited', 'quota_exhausted_limited', 'codex_usage_limited', 'codex_rate_limited',
  'rate_limit_exceeded', 'insufficient_quota',
]);

function captureCapacityReplay(ds: DaemonSession, record: FailedTurnRecord, scheduledCaller?: TrustedCaller): void {
  if (record.status !== 'failed' || !capacityFailureCodes.has(record.errorCode ?? '')
    || ds.session.larkAppId !== ds.larkAppId || ds.session.chatId !== ds.chatId
    || record.crossChatOrigin || failedTurnCrossChatOrigin(ds.session, record.turnId)
    || (!record.silent && !turnAnswersInChat(ds, record.turnId))
    || ds.session.headless || !ds.session.rootMessageId) return;
  const observedCallers = [
    ds.activeInteractiveTurn?.turnId === record.turnId ? ds.activeInteractiveTurn.caller : undefined,
    ds.managedTurnOrigin?.turnId === record.turnId ? ds.managedTurnOrigin.trustedCaller ?? undefined : undefined,
    scheduledCaller ?? ds.scheduledTurnCallers?.get(record.turnId),
    ds.session.failedTurnRecovery?.turnId === record.turnId
      ? ds.session.failedTurnRecovery.caller : undefined,
  ].filter((caller): caller is TrustedCaller => !!caller);
  // A caller-less replay is safe only with positive non-person provenance. In
  // particular, legacy/unknown sender types and rejected scheduled-caller cache
  // entries must not turn a possible human into an unrestricted service turn.
  // A bot's own open/union ids are not a human principal; a service recovery
  // continuation instead proves its class by having no personal fields at all.
  const hasUnverifiedCaller = observedCallers.some(caller => {
    if (caller.requestLarkAppId !== ds.larkAppId
      || caller.botOwner || caller.taskContinuation || caller.verifiedEmail
      || caller.source === 'schedule_creator') return true;
    const explicitBot = caller.senderType === 'bot';
    const serviceRecovery = caller.source === 'failed_turn_recovery'
      && caller.senderType === undefined && !caller.requestUserOpenId && !caller.requestUserUnionId;
    return !explicitBot && !serviceRecovery;
  });
  if (!record.trustedCaller && hasUnverifiedCaller) return;
  // In a shared session, preserve a positively recorded plain-chat destination
  // as well as frozen thread/quote targets.
  if (!record.silent && ds.scope === 'chat' && !ds.session.turnReplyContexts?.[record.turnId]
    && !pickTurnReplyTarget(ds.session, record.turnId)?.rootMessageId) return;
  record.capacityReplay = {
    larkAppId: ds.larkAppId,
    chatId: ds.chatId,
    rootMessageId: ds.session.rootMessageId,
    replyTarget: { ...frozenReplyContextForTurn(ds, record.turnId).target },
  };
}

function originalCapacityOutput(
  ds: DaemonSession, record: Pick<FailedTurnRecord, 'originalTurnId' | 'turnId'>,
  continuationTurnIds: readonly string[] = [],
): 'already_answered' | 'delivery_unknown' | undefined {
  try {
    const dataDir = config.session.dataDir;
    const ledger = new TurnSendLedger(dataDir);
    const journal = outputDeliveryJournal(dataDir, ds.larkAppId);
    const protectedResults = new ProtectedResultStore(dataDir);
    for (const turnId of new Set([record.originalTurnId ?? record.turnId, record.turnId, ...continuationTurnIds])) {
      const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId };
      const scheduled = settleScheduledSend(dataDir, ds.session, turnId, {
        treatPartialAsUnknown: true,
        ignoreReceipt: receipt => isCapacityNoticeReceipt(receipt, journal.forTurn(key.sessionId, turnId)),
      });
      if (scheduled.state === 'delivered') return 'already_answered';
      if (scheduled.state === 'in_flight'
        || (scheduled.state === 'failed' && scheduled.errorCode === 'schedule_send_unknown')) return 'delivery_unknown';
      const state = ledger.tryWithReceiptLock(key, () => {
        if (ds.chatId.startsWith('oc_')) {
          const protectedFinal = protectedResults.finalDeliveryStatus(ds.larkAppId, ds.session.sessionId, turnId, ds.chatId,
            (ds.session.projectRouteRevision ?? 1) > 1);
          if (protectedFinal.completed?.length) return 'already_answered' as const;
          if (protectedFinal.uncertain) return 'delivery_unknown' as const;
        }
        const output = existingImDeliveryOutput({ dataDir, key, journal, ignoreCapacityNotices: true }, ledger);
        return output?.kind === 'delivered' ? 'already_answered' as const
          : output ? 'delivery_unknown' as const : 'no_receipt' as const;
      });
      if (state !== 'no_receipt') return state ?? 'delivery_unknown';
    }
    return undefined;
  } catch {
    return 'delivery_unknown';
  }
}

/** The worker can wait after the host records acceptance. Recheck original
 * delivery at its pre-write admission, including provider continuations. */
export function canAdmitScheduledCapacityReplay(ds: DaemonSession, turnId: string): boolean {
  const replay = ds.session.failedTurnRecovery;
  if (!replay?.scheduleReplay || replay.turnId !== turnId || !replay.resultId) return false;
  const firstReplayTurn = replay.recoveryLogicalTurnId ?? turnId;
  const failure = ds.session.lastFailedTurn;
  replayRecoveryObservations();
  const result = recoveryOutcomeStore().read(replay.resultId);
  if (!result || result.appId !== ds.larkAppId || result.targetSessionId !== ds.session.sessionId
    || result.turnId !== firstReplayTurn || result.originalTurnId !== replay.originalTurnId
    || result.dispatch === 'cancelled') {
    return false;
  }
  const failureMatchesReplay = Boolean(
    failure && (
      failure.recovery?.resultId === replay.resultId
      || (failure.originalTurnId ?? failure.turnId) === replay.originalTurnId
      || failure.turnId === replay.originalTurnId
    ),
  );
  if (firstReplayTurn === turnId) {
    if (!failure || !failureMatchesReplay || failure.capacityReplayRetired || result.execution) return false;
    return !originalCapacityOutput(
      ds,
      { originalTurnId: replay.originalTurnId, turnId: firstReplayTurn },
      [failure.turnId, ...(failure.originalTurnId ? [failure.originalTurnId] : [])],
    );
  }
  if (failureMatchesReplay && failure?.capacityReplayRetired) return false;
  if (result.execution?.status === 'completed' || result.execution?.status === 'cancelled') return false;
  const continuationTurnIds = Object.values(ds.session.scheduledRuns ?? {})
    .filter(run => run.recoveryOfTurnId === replay.originalTurnId)
    .map(run => run.turnId);
  return !originalCapacityOutput(ds, { originalTurnId: replay.originalTurnId, turnId: firstReplayTurn }, continuationTurnIds);
}

function recordLimitedFailedTurnInternal(
  ds: DaemonSession,
  turnId: string | undefined,
  options: { scheduleRetryOnError: boolean },
): void {
  if (!turnId || ds.lastCliInputTurnId !== turnId || !ds.usageLimit?.limited) return;
  // This snapshot exists for limits that never reach turn_terminal. Once the
  // turn has an observed terminal, recordFailedTurnTerminal owns its outcome; a
  // later `limited` frame is the sticky ds.usageLimit carried past the turn, not
  // a new failure. A recovery turn keeps its caller in failedTurnRecovery after
  // the terminal, so without this an answered recovery is recorded as
  // rate_limited and offered for replay.
  if (ds.terminalIdentityTurnIds?.has(turnId)) return;

  const previous = ds.session.lastFailedTurn;
  if (previous?.turnId === turnId) {
    if (!previous.limitedSnapshot || previous.recovery) return;
    if (failedTurnDirectFailureProofMatches(previous, ds.usageLimit)) {
      cancelLimitedFailedTurnRecordRetry(ds);
      return;
    }
    const updated = syncFailedTurnDirectFailureProof(previous, ds.usageLimit);
    ds.session.lastFailedTurn = updated;
    try {
      store.updateSession(ds.session);
      cancelLimitedFailedTurnRecordRetry(ds);
    } catch (err) {
      ds.session.lastFailedTurn = previous;
      if (options.scheduleRetryOnError) retryLimitedFailedTurnRecord(ds, turnId);
      throw err;
    }
    return;
  }

  const caller = failedTurnCaller(ds, turnId);
  const record = buildFailedTurnRecord({
    turnId,
    status: 'failed',
    errorCode: `${ds.usageLimit.kind}_limited`,
  }, {
    userPrompt: ds.lastUserPrompt, cliInput: ds.lastCliInput,
    isFollowUp: ds.lastCliInputIsFollowUp ?? ds.session.lastCliInputIsFollowUp,
    hookEnvelope: ds.lastHookEnvelope ?? ds.session.lastHookEnvelope,
    codexAppInput: ds.lastCodexAppInput,
    attachments: ds.session.lastAttachments, localImages: ds.session.lastLocalImages,
    trustedCaller: caller, silent: isSilentScheduledTurn(ds, turnId),
    originalTurnId: ds.session.failedTurnRecovery?.turnId === turnId
      ? ds.session.failedTurnRecovery.originalTurnId : turnId,
  });
  if (record) {
    record.limitedSnapshot = true;
    if (!record.silent && turnAnswersInChat(ds, turnId)) record.answersInChat = true;
    captureCapacityReplay(ds, record);
    if (!caller && !record.capacityReplay) return;
    ds.session.lastFailedTurn = syncFailedTurnDirectFailureProof(record, ds.usageLimit);
    try {
      store.updateSession(ds.session);
      cancelLimitedFailedTurnRecordRetry(ds);
    } catch (err) {
      ds.session.lastFailedTurn = previous;
      if (options.scheduleRetryOnError) retryLimitedFailedTurnRecord(ds, turnId);
      throw err;
    }
  }
}

/** Some structured quota failures have no turn_terminal. Record their input
 * once at the native limited edge, while the authenticated turn still exists.
 * Unclaimed provisional snapshots also track live `directFailure` proof updates
 * and revocations without ever mutating real terminals or claimed recoveries. */
export function recordLimitedFailedTurn(ds: DaemonSession, turnId: string | undefined): void {
  recordLimitedFailedTurnInternal(ds, turnId, { scheduleRetryOnError: true });
}

/** Invalidate only unclaimed provisional observations. Durable recovery
 * receipts and real failed terminals must survive status/terminal updates.
 * Validates provisional status and `turnId` BEFORE cancelling any pending retry
 * so an unrelated turn cannot cancel another turn's sole cleanup timer, and
 * preserves any `currentGenerationCompleted` authorization across follow-up calls. */
export function clearLimitedFailedTurn(
  ds: DaemonSession,
  turnId?: string,
  authorization?: { currentGenerationCompleted?: boolean },
): void {
  const record = ds.session.lastFailedTurn;
  if (!record?.limitedSnapshot || record.recovery || (turnId !== undefined && record.turnId !== turnId)) return;
  cancelLimitedFailedTurnRecordRetry(ds);
  const existing = limitedFailedTurnClearRetries.get(ds);
  const preservedCompletedAuth = Boolean(
    existing?.currentGenerationCompleted
    && existing.turnId === record.turnId
    && existing.failedAt === record.failedAt
    && existing.worker === ds.worker
    && existing.workerGeneration === ds.workerGeneration
    && existing.sessionWorkerGeneration === ds.session.workerGeneration,
  );
  const effectiveAuthorization = authorization?.currentGenerationCompleted || preservedCompletedAuth
    ? { currentGenerationCompleted: true }
    : authorization;
  cancelLimitedFailedTurnClearRetry(ds);
  delete ds.session.lastFailedTurn;
  try {
    store.updateSession(ds.session);
  } catch (err) {
    ds.session.lastFailedTurn = record;
    logger.warn(`[recovery] limited failed-turn cleanup failed; scheduling retry: ${err instanceof Error ? err.message : String(err)}`);
    retryLimitedFailedTurnClear(ds, record, effectiveAuthorization);
  }
}

/** Terminal evidence fields that distinguish a true redelivery from a later
 * semantic update for the same scheduled execution. Compare the effective
 * record values so omitted/undefined normalization matches buildFailedTurnRecord. */
function sameFormalTerminalEvidence(
  previous: FailedTurnRecord,
  terminal: {
    status: string;
    errorCode?: string;
    retryable?: boolean;
    directFailure?: true;
    recoveredRemoteTurn?: true;
    traexPromptCheckpoint?: FailedTurnRecord["traexPromptCheckpoint"];
  },
): boolean {
  if (previous.status !== terminal.status) return false;
  if ((previous.errorCode ?? undefined) !== (terminal.errorCode ?? undefined)) return false;
  if ((previous.retryable ?? undefined) !== (terminal.retryable ?? undefined)) return false;
  const previousDirectFailure = terminal.status === 'failed' && previous.directFailure === true;
  const nextDirectFailure = terminal.status === 'failed' && terminal.directFailure === true;
  if (previousDirectFailure !== nextDirectFailure) return false;
  if ((previous.recoveredRemoteTurn === true) !== (terminal.recoveredRemoteTurn === true)) return false;
  // Checkpoint is produced by the same path and redelivered verbatim; a value
  // change always changes the JSON. Key-only reordering can only miss a fast
  // path (rebuild), never drop new evidence.
  if (JSON.stringify(previous.traexPromptCheckpoint ?? null)
      !== JSON.stringify(terminal.traexPromptCheckpoint ?? null)) return false;
  return true;
}

/** A generation-matched redelivery may recapture a capacity replay route that
 * the generation-fenced first record lacked (its capture call was skipped).
 * Probe a scratch record through the real capture gates and require a verified
 * principal: a scheduled creator known only by an incomplete union-only id must
 * never be turned into a caller-less service replay once that unverified caller
 * leaves the observed set. */
/** Stable schedule identity for capture gates across duplicate redeliveries.
 * The live `scheduledTurnCallers` entry is retired by the first terminal, so a
 * later identical delivery cannot rely on the snapshot alone. The durable
 * authority record keeps the task's owner claim; this is what lets a genuinely
 * owner-less task stay caller-less while a union-only human claim stays blocked.
 * Returns the raw provenance caller (which may be an un-verified union-only
 * identity); callers that fail the ou_ gate are rejected inside capture. */
function resolveScheduledCaptureCaller(
  ds: DaemonSession,
  turnId: string,
  snapshotCaller: TrustedCaller | undefined,
): { caller: TrustedCaller | undefined; authorityResolved: boolean } {
  if (snapshotCaller) return { caller: snapshotCaller, authorityResolved: true };
  const taskId = parseScheduledTurnId(turnId);
  if (!taskId) return { caller: undefined, authorityResolved: false };
  const authority = getScheduleAuthorityRecord(taskId, ds.larkAppId);
  if (!authority) return { caller: undefined, authorityResolved: false };
  return { caller: trustedCallerForScheduledTask(authority.task, ds.larkAppId), authorityResolved: true };
}

function capacityReplayEnrichmentPending(
  ds: DaemonSession,
  previous: FailedTurnRecord,
  terminal: { turnId: string; status: string; errorCode?: string },
  context: { workerGeneration: number; caller: TrustedCaller | undefined; silent: boolean; scheduledCaller?: TrustedCaller },
): boolean {
  if (!capacityFailureCodes.has(terminal.errorCode ?? '')) return false;
  if (ds.session.workerGeneration !== context.workerGeneration) return false;
  if (previous.capacityReplay) return false;
  const validatedPrincipal = context.caller ?? previous.trustedCaller;
  const { caller: stableScheduledCaller, authorityResolved } = resolveScheduledCaptureCaller(
    ds, terminal.turnId, context.scheduledCaller,
  );
  // Without any durable authority identity we cannot distinguish an owner-less
  // task from an unverified union-only creator; keep the conservative
  // principal-present gate so a vanished unverified caller is never promoted to
  // an unrestricted caller-less replay.
  if (!authorityResolved && !validatedPrincipal) return false;
  const scratch = {
    status: terminal.status,
    errorCode: terminal.errorCode,
    turnId: terminal.turnId,
    silent: context.silent,
    trustedCaller: validatedPrincipal,
  } as FailedTurnRecord;
  captureCapacityReplay(ds, scratch, stableScheduledCaller);
  return Boolean(scratch.capacityReplay);
}

/** Terminal bookkeeping shares the provisional snapshot's lifecycle owner.
 * The caller/silent facts are captured by the daemon before releasing the
 * active turn; a late terminal must not erase an already-claimed receipt. */
export function recordFailedTurnTerminal(
  ds: DaemonSession,
  terminal: { turnId: string; status: string; errorCode?: string; retryable?: boolean; directFailure?: true; recoveredRemoteTurn?: true; traexPromptCheckpoint?: FailedTurnRecord["traexPromptCheckpoint"] },
  context: { workerGeneration: number; caller: TrustedCaller | undefined; silent: boolean; scheduledCaller?: TrustedCaller },
): void {
  const pendingRecordRetry = limitedFailedTurnRecordRetries.get(ds);
  if (pendingRecordRetry?.turnId === terminal.turnId) {
    cancelLimitedFailedTurnRecordRetry(ds);
  }
  if ((terminal.status === 'completed' || terminal.status === 'cancelled')
    && ds.session.workerGeneration === context.workerGeneration) {
    const original = ds.session.lastFailedTurn;
    if (original?.turnId === terminal.turnId && capacityFailureCodes.has(original.errorCode ?? '')) {
      const transaction = pending.get(recoveryRoute(ds));
      if (transaction?.failedTurnId === terminal.turnId) transaction.cancelled = true;
      if (original.recovery || !original.limitedSnapshot) {
        original.capacityReplayRetired = true;
        store.updateSession(ds.session);
      }
    }
    clearLimitedFailedTurn(ds, terminal.turnId, { currentGenerationCompleted: true });
  }
  if (terminal.status === 'completed' && ds.session.workerGeneration === context.workerGeneration) {
    if (clearRecoveredRemoteTurnMarker(ds.session, terminal.turnId)) {
      // Keep the failed-turn record available for /retry, but stop presenting
      // its historical recovered failure as current orphan evidence. Keep the
      // in-memory clear on an I/O error so the live-owner guard stays safe;
      // the next admission/snapshot persists it again.
      try { store.updateSession(ds.session); }
      catch (error) { logger.warn(`[recovery] Failed to clear recovered-turn marker: ${String(error)}`); }
    }
  }
  if (terminal.status !== 'failed' && terminal.status !== 'ambiguous') return;
  // A fail-closed refusal of synthetic maintenance is expected operational
  // state, not a failed human turn. Recording it would reuse ds.lastCliInput
  // from the previous human turn and make /retry replay already-completed work.
  if (isAutoCompactSafeComposerRefusal(terminal)) return;
  if (ds.lastCliInputTurnId !== terminal.turnId
      || ds.session.lastFailedTurn?.turnId === terminal.turnId && ds.session.lastFailedTurn.recovery) return;
  // A duplicate scheduled terminal arrives after live authority was retired.
  // Fast-return only for an exact redelivery of the same formal evidence;
  // reflush the same record in case the first store write threw. A later
  // producer can report a real semantic change for the same execution (e.g.
  // rate limit -> auth failure after a worker replacement), so a same-status
  // terminal with new error/evidence must flow through the rebuild below.
  const previous = ds.session.lastFailedTurn;
  if (previous?.turnId === terminal.turnId && !previous.limitedSnapshot
      && parseScheduledTurnId(terminal.turnId)
      && sameFormalTerminalEvidence(previous, terminal)) {
    // An evidence-identical redelivery from the current worker generation can
    // carry credential auth metadata the older-generation first record could
    // not attach (an old generation must not borrow the new revision). Only
    // fast-path when this context adds no new/different authentication;
    // otherwise fall through to the rebuild, metadata and observer below.
    const currentAuthentication = authenticationFailureMetadata(
      ds, { errorCode: terminal.errorCode ?? '' } as FailedTurnRecord, context.workerGeneration);
    const authenticationAlreadyRecorded = !currentAuthentication
      || (previous.authentication?.domain === currentAuthentication.domain
        && previous.authentication?.revision === currentAuthentication.revision);
    // A stale-generation/historical first record can be missing the verified
    // principal because the generation fence skipped the caller/capture paths.
    // An evidence-identical redelivery from the current generation may now carry
    // a validated caller; the fast path must not reflush that incomplete record,
    // so fall through to rebuild, bind the principal and recapture capacity
    // replay. An unverified/absent caller must not trigger a rebuild that would
    // lose the first capture's fail-closed caller signal.
    const callerAlreadyRecorded = Boolean(previous.trustedCaller) || !context.caller;
    // The first record may carry a verified caller but no replay route because
    // its generation fence skipped capture; a current-generation redelivery can
    // now supply that route, so the fast path must also wait for it.
    const replayAlreadyRecorded = !capacityReplayEnrichmentPending(ds, previous, terminal, context);
    if (authenticationAlreadyRecorded && callerAlreadyRecorded && replayAlreadyRecorded) {
      // Persist the reflush first; a write failure must skip observation. The
      // authentication observer is idempotent per credential revision and
      // notice claim, so an exact redelivery safely retries a transient first
      // observation failure (e.g. health-store write/ENOSPC) instead of leaving
      // credential health permanently unknown. No authentication => no-op.
      store.updateSession(ds.session);
      observeAuthenticationFailure(ds, previous);
      return;
    }
  }
  const originalTurnId = ds.session.failedTurnRecovery?.turnId === terminal.turnId
    ? ds.session.failedTurnRecovery.originalTurnId : terminal.turnId;
  const crossChatOrigin = failedTurnCrossChatOrigin(ds.session, terminal.turnId)
    ?? (originalTurnId ? failedTurnCrossChatOrigin(ds.session, originalTurnId) : undefined);
  const record = buildFailedTurnRecord({ ...terminal, status: terminal.status }, {
    userPrompt: ds.lastUserPrompt, cliInput: ds.lastCliInput,
    isFollowUp: ds.lastCliInputIsFollowUp ?? ds.session.lastCliInputIsFollowUp,
    hookEnvelope: ds.lastHookEnvelope ?? ds.session.lastHookEnvelope,
    codexAppInput: ds.lastCodexAppInput,
    attachments: ds.session.lastAttachments, localImages: ds.session.lastLocalImages,
    trustedCaller: context.caller, silent: context.silent,
    originalTurnId,
  });
  // Where its answer was to go is known only now (HTTP and suppression state
  // is dropped once the terminal settles): freeze it for rewind and visible retries.
  if (record && !context.silent && turnAnswersInChat(ds, terminal.turnId)) record.answersInChat = true;
  if (record && terminal.recoveredRemoteTurn) record.recoveredRemoteTurn = true;
  if (record && crossChatOrigin) record.crossChatOrigin = crossChatOrigin;
  if (record && previous?.turnId === terminal.turnId && !previous.limitedSnapshot
      && parseScheduledTurnId(terminal.turnId)) {
    // The watchdog keys its retry on the first failure timestamp; keep that
    // key stable even when a later terminal refines the failure evidence. The
    // turn's verified principal is immutable for a scheduled occurrence, so a
    // rebuilt record that lost the live map entry inherits the prior decision
    // instead of downgrading to a caller-less service turn.
    record.failedAt = previous.failedAt;
    if (!record.trustedCaller) {
      // Reuse the daemon's recorded-caller resolution so the app/open_id and
      // cross-chat checks still gate the inherited principal.
      const inheritedCaller = failedTurnCaller(ds, terminal.turnId, { includeRecordedCaller: true });
      if (inheritedCaller) record.trustedCaller = inheritedCaller;
    }
  }
  if (record) {
    if (ds.session.workerGeneration === context.workerGeneration) {
      const { caller: captureScheduledCaller } = resolveScheduledCaptureCaller(
        ds, terminal.turnId, context.scheduledCaller,
      );
      captureCapacityReplay(ds, record, captureScheduledCaller);
    }
    const authentication = authenticationFailureMetadata(ds, record, context.workerGeneration);
    if (authentication) record.authentication = authentication;
    ds.session.lastFailedTurn = record; store.updateSession(ds.session);
    observeAuthenticationFailure(ds, record);
  }
}

export type FailedTurnRecoveryResult =
  | { ok: false; error: string }
  | { ok: true; state: NonNullable<FailedTurnRecord['recovery']>['state']; sessionId: string; turnId: string; originalTurnId: string; resultId?: string };

function receipt(record: FailedTurnRecord): FailedTurnRecoveryResult {
  const value = record.recovery!;
  return { ok: true, state: value.state, sessionId: value.sessionId, turnId: value.turnId,
    originalTurnId: record.originalTurnId ?? record.turnId, ...(value.resultId ? { resultId: value.resultId } : {}) };
}

function newerInput(ds: DaemonSession, record: FailedTurnRecord, allowRecoveryTurnId?: string): boolean {
  const activeTurnId = ds.activeInteractiveTurn?.turnId;
  const activeIsForeign = Boolean(
    activeTurnId && activeTurnId !== record.turnId && activeTurnId !== allowRecoveryTurnId,
  );
  const lastInputIsForeign = Boolean(
    ds.lastCliInputTurnId
    && ds.lastCliInputTurnId !== record.turnId
    && ds.lastCliInputTurnId !== allowRecoveryTurnId,
  );
  const failedAtMs = Date.parse(record.failedAt);
  if (!Number.isFinite(failedAtMs) || !Number.isFinite(ds.lastMessageAt)) {
    return true;
  }
  const directTerminalAfterFailure = ds.lastDirectTerminalInputAt !== undefined
    && (!Number.isFinite(ds.lastDirectTerminalInputAt) || ds.lastDirectTerminalInputAt > failedAtMs);
  return ['backoff', 'dispatching'].includes(ds.session.ordinaryTurnRecovery?.status ?? '')
    || hasProtectedSessionMutationOwnership(ds)
    || !!ds.pendingPrompt || !!ds.pendingFollowUps?.length || !!ds.pendingFollowUpTurnIds?.length
    || activeIsForeign
    || lastInputIsForeign
    || directTerminalAfterFailure
    || ds.lastMessageAt > failedAtMs
    || ds.lastScreenStatus === 'working' || ds.lastScreenStatus === 'analyzing';
}

function hasNewerTargetInput(target: DaemonSession, allowRecoveryTurnId: string, createdAtMs: number): boolean {
  const activeTurnId = target.activeInteractiveTurn?.turnId;
  const activeIsForeign = Boolean(activeTurnId && activeTurnId !== allowRecoveryTurnId);
  const lastInputIsForeign = Boolean(
    target.lastCliInputTurnId && target.lastCliInputTurnId !== allowRecoveryTurnId,
  );
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(target.lastMessageAt)) {
    return true;
  }
  return ['backoff', 'dispatching'].includes(target.session.ordinaryTurnRecovery?.status ?? '')
    || hasProtectedSessionMutationOwnership(target)
    || !!target.pendingPrompt || !!target.pendingFollowUps?.length || !!target.pendingFollowUpTurnIds?.length
    || activeIsForeign
    || lastInputIsForeign
    || target.lastDirectTerminalInputAt !== undefined
    || target.lastMessageAt > createdAtMs
    || target.lastScreenStatus === 'working' || target.lastScreenStatus === 'analyzing';
}

function capacityFailureStillCurrent(ds: DaemonSession, record: FailedTurnRecord): boolean {
  return !record.capacityReplayRetired && (!record.limitedSnapshot
    || (!!ds.usageLimit?.limited && ds.lastScreenStatus === 'limited'
      && !ds.terminalIdentityTurnIds?.has(record.turnId)));
}

/** Admin-only primitive; polling, error classification and delay policy stay
 * outside Botmux. A durable attempting receipt precedes every side effect.
 * Unknown admission is never replayed, including after daemon restart. */
export async function recoverFailedTurn(sessionId: string, request: FailedTurnRecoveryRequest, authorization?: { stillAllowed(): boolean }): Promise<FailedTurnRecoveryResult> {
  const allowed = () => { try { return authorization?.stillAllowed() !== false; } catch { return false; } };
  if (!allowed()) return { ok: false, error: 'recovery_authorization_changed' };
  const initial = findActiveBySessionId(sessionId);
  const row = initial?.session ?? store.getOwnedSession(sessionId);
  const old = row?.lastFailedTurn;
  if (!row || !old || old.turnId !== request.turnId || old.failedAt !== request.failedAt) {
    return { ok: false, error: 'failure_changed' };
  }
  if (old.crossChatOrigin
      || failedTurnCrossChatOrigin(row, old.turnId)
      || failedTurnCrossChatOrigin(row, old.originalTurnId ?? old.turnId)) {
    return { ok: false, error: 'original_actor_unavailable' };
  }
  if (old.recovery) {
    return old.recovery.requestId === request.requestId && old.recovery.mode === request.mode
      ? receipt(old) : { ok: false, error: 'failure_already_claimed' };
  }
  if (!initial || initial.session.status !== 'active') return { ok: false, error: 'session_not_active' };
  const key = recoveryRoute(initial);
  if (pending.has(key)) return { ok: false, error: 'recovery_in_progress' };
  const transaction = { originalTurnId: old.originalTurnId ?? old.turnId, failedTurnId: old.turnId, cancelled: false };
  pending.set(key, transaction);
  try {
    return await withBotTurnMutation(initial.larkAppId, async () => {
      if (!allowed()) return { ok: false, error: 'recovery_authorization_changed' };
      const ds = findActiveBySessionId(sessionId);
      const record = ds?.session.lastFailedTurn;
      if (!ds || ds !== initial || record !== old || record.turnId !== request.turnId
          || record.failedAt !== request.failedAt) return { ok: false, error: 'failure_changed' };
      // Harvested-answer self-heal may never emit another screen frame. Do not
      // replay a provisional quota observation after native recovery succeeds.
      if (!capacityFailureStillCurrent(ds, record)) {
        return { ok: false, error: 'failure_changed' };
      }
      if (record.crossChatOrigin
          || failedTurnCrossChatOrigin(ds.session, record.turnId)
          || failedTurnCrossChatOrigin(ds.session, record.originalTurnId ?? record.turnId)) {
        return { ok: false, error: 'original_actor_unavailable' };
      }
      const isCapacityFailure = record.status === 'failed'
        && capacityFailureCodes.has(record.errorCode ?? '');
      const isCapacityRetry = request.mode === 'retry' && isCapacityFailure;
      const replay = isCapacityRetry ? record.capacityReplay : undefined;
      const caller = record.trustedCaller;
      if (replay && (replay.larkAppId !== ds.larkAppId || replay.chatId !== ds.chatId
          || replay.rootMessageId !== ds.session.rootMessageId)) return { ok: false, error: 'recovery_route_changed' };
      if (caller ? (caller.senderType !== 'user' || caller.requestLarkAppId !== ds.larkAppId
          || !caller.requestUserOpenId?.startsWith('ou_')) : !replay) {
        return { ok: false, error: 'original_actor_unavailable' };
      }
      const originalActorAllowed = () => !caller || canTalk(ds.larkAppId, ds.chatId,
        caller.requestUserOpenId, undefined, caller.requestUserUnionId, ds.chatType);
      if (!originalActorAllowed()) return { ok: false, error: 'original_actor_no_longer_allowed' };
      if (!allowed() || transaction.cancelled || newerInput(ds, record)) return { ok: false, error: 'newer_input' };
      if (ds.adoptedFrom || ds.initConfig?.adoptMode || isRemoteBackendSession(ds)
          || ds.session.principalLane || ds.session.workspaceRetirement) {
        return { ok: false, error: 'recovery_unsupported' };
      }
      const output = isCapacityFailure ? originalCapacityOutput(ds, record) : undefined;
      if (output) return { ok: false, error: output };
      const taskId = parseScheduledTurnId(transaction.originalTurnId)
        ?? (caller?.source === 'schedule_creator' ? caller.taskId : undefined);
      const scheduledReplay = isCapacityRetry && taskId ? scheduledSessionRun(ds.session, transaction.originalTurnId) : undefined;
      if (isCapacityFailure && taskId && !scheduledReplay?.replayAuthorityKey) {
        return { ok: false, error: 'schedule_original_authority_unavailable' };
      }
      const proposedTurnId = taskId ? `schedule:${taskId}:${randomUUID()}` : `bmx-recovery-${randomUUID()}`;
      const outcome = prepareRecoveryOutcome(ds, record, request.requestId, proposedTurnId);
      const turnId = outcome.turnId;
      record.recovery = { requestId: request.requestId, mode: request.mode,
        turnId, sessionId, state: 'attempting', resultId: outcome.id };
      let persistedState: NonNullable<FailedTurnRecord['recovery']>['state'] = 'attempting';
      let persistedSessionId = sessionId;
      const persistRecord = () => {
        // Session Store refreshes nested objects from SQLite on every write.
        // Reattach the transaction's receipt before each source-row persist.
        ds.session.lastFailedTurn = record;
        store.updateSession(ds.session);
        if (record.recovery) {
          persistedState = record.recovery.state;
          persistedSessionId = record.recovery.sessionId;
        }
      };
      // Throws before close/IPC when persistence is unavailable; roll back
      // the in-memory attempting receipt so subsequent attempts are not wedged.
      try {
        persistRecord();
      } catch (err) {
        delete record.recovery;
        ds.session.lastFailedTurn = record;
        throw err;
      }
      const setState = (state: NonNullable<FailedTurnRecord['recovery']>['state']): FailedTurnRecoveryResult => {
        record.recovery!.state = state;
        try {
          persistRecord();
        } catch (err) {
          record.recovery!.state = persistedState;
          record.recovery!.sessionId = persistedSessionId;
          ds.session.lastFailedTurn = record;
          throw err;
        }
        try { recoveryOutcomeStore().dispatch(outcome.id, state); } catch {}
        return receipt(record);
      };
      const settleDispatchUnknown = (): FailedTurnRecoveryResult => {
        const reportedSessionId = record.recovery!.sessionId;
        record.recovery!.state = 'dispatch_unknown';
        try {
          persistRecord();
        } catch (err) {
          record.recovery!.state = persistedState;
          record.recovery!.sessionId = persistedSessionId;
          ds.session.lastFailedTurn = record;
          logger.warn(`[recovery] failed to persist dispatch_unknown receipt; keeping ${persistedState} fence: ${err instanceof Error ? err.message : String(err)}`);
          try { recoveryOutcomeStore().dispatch(outcome.id, 'dispatch_unknown'); } catch {}
          return {
            ok: true,
            state: 'dispatch_unknown',
            sessionId: reportedSessionId,
            turnId: record.recovery!.turnId,
            originalTurnId: record.originalTurnId ?? record.turnId,
            ...(record.recovery!.resultId ? { resultId: record.recovery!.resultId } : {}),
          };
        }
        try { recoveryOutcomeStore().dispatch(outcome.id, 'dispatch_unknown'); } catch {}
        return receipt(record);
      };
      let target = ds;
      let freshTargetCreatedAt: number | undefined;
      let ipcAttempted = false;
      let abandoned = false;
      const previousActive = ds.activeInteractiveTurn;
      const previousReply = ds.currentReplyTarget;
      const previousRecovery = ds.session.failedTurnRecovery;
      const previousReplyTargets = ds.session.replyTargets;
      const previousReplyContexts = ds.session.turnReplyContexts;
      const previousReplyPruned = ds.session.replyTargetsPrunedThrough;
      const previousReplyEvictedAt = ds.session.replyTargetsEvictedAt;
      const previousScheduledRun = ds.session.scheduledRun;
      const previousDeferredScheduleRun = ds.session.deferredScheduleRun
        ? { ...ds.session.deferredScheduleRun } : undefined;
      const previousDeferredUnconfirmedTurnId = ds.deferredScheduleUnconfirmedTurnId;
      const abandonUndispatched = () => {
        if (abandoned) return;
        abandoned = true;
        disarmSilentScheduledTurn(target, turnId);
        if (target !== ds) {
          try {
            store.closeSession(target.session.sessionId);
          } catch (err) {
            logger.warn(`[recovery] failed to close abandoned fresh session: ${err instanceof Error ? err.message : String(err)}`);
          }
          const registry = getActiveSessionsRegistry();
          if (registry?.get(activeSessionKey(target)) === target) registry.delete(activeSessionKey(target));
        } else {
          target.activeInteractiveTurn = previousActive;
          target.currentReplyTarget = previousReply;
          target.session.currentReplyTarget = previousReply ? { ...previousReply } : undefined;
          target.session.failedTurnRecovery = previousRecovery;
          target.session.replyTargets = previousReplyTargets;
          target.session.turnReplyContexts = previousReplyContexts;
          target.session.replyTargetsPrunedThrough = previousReplyPruned;
          target.session.replyTargetsEvictedAt = previousReplyEvictedAt;
          // Identity preparation can transfer the unpublished topic before
          // the final authority check throws. Only undo our own transfer.
          if (scheduledReplay && previousDeferredScheduleRun
            && previousDeferredScheduleRun.turnId !== turnId
            && target.session.deferredScheduleRun?.turnId === turnId) {
            target.session.deferredScheduleRun = previousDeferredScheduleRun;
            target.deferredScheduleUnconfirmedTurnId = previousDeferredUnconfirmedTurnId;
          }
          if (scheduledReplay && taskId) {
            if (target.session.scheduledRun?.turnId === turnId) target.session.scheduledRun = previousScheduledRun;
            delete target.session.scheduledRuns?.[turnId];
            delete target.session.scheduledRunOutstanding?.[turnId];
            revokeManualRunTurn(taskId, scheduledReplay.runId, turnId, ds.larkAppId);
          }
          try {
            store.updateSession(target.session);
          } catch (err) {
            logger.warn(`[recovery] failed to persist abandoned session rollback: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      };
      try {
        if (request.mode === 'fresh') {
          const closed = await closeSessionForBackgroundCleanup(sessionId, 'failed-turn recovery');
          if (!closed.ok || closed.outcome !== 'closed') return setState('dispatch_unknown');
          if (!allowed() || transaction.cancelled || newerInput(ds, record, turnId)) return setState('cancelled');
          const created = store.createSession(ds.chatId, ds.session.rootMessageId, ds.session.title,
            ds.chatType, ds.scope, { source: 'other', inherit: ds.session });
          created.larkAppId = ds.larkAppId;
          inheritSessionLaunchConfiguration(ds.session, created);
          for (const name of ['ownerOpenId', 'ownerUnionId', 'creatorOpenId', 'lastCallerOpenId',
            'larkThreadId', 'whiteboardId', 'quoteTargetId',
            'quoteTargetSenderOpenId', 'quoteTargetSenderIsBot'] as const) {
            if (name in ds.session) (created as unknown as Record<string, unknown>)[name] = structuredClone(ds.session[name as keyof Session]);
          }
          created.workingDir = ds.workingDir ?? ds.session.workingDir;
          store.updateSession(created, { modelPinWrite: true });
          freshTargetCreatedAt = Date.now();
          target = { session: created, worker: null, workerPort: null, workerToken: null,
            larkAppId: ds.larkAppId, chatId: ds.chatId, chatType: ds.chatType, scope: ds.scope,
            workingDir: created.workingDir, spawnedAt: freshTargetCreatedAt, cliVersion: ds.cliVersion,
            ownerOpenId: created.ownerOpenId, lastMessageAt: freshTargetCreatedAt, hasHistory: false } as DaemonSession;
          record.recovery!.sessionId = created.sessionId;
          const registry = getActiveSessionsRegistry();
          if (!registry || !setActiveSessionIfActive(registry, activeSessionKey(target), target)) {
            store.closeSession(created.sessionId);
            return setState('dispatch_unknown');
          }
        }
        const recoveredCaller: TrustedCaller = caller ? { ...caller,
          source: caller.source === 'schedule_creator' ? caller.source : 'failed_turn_recovery' }
          : { requestLarkAppId: ds.larkAppId, source: 'failed_turn_recovery' };
        if (replay && recoveredCaller.source === 'failed_turn_recovery'
            && /^om_[A-Za-z0-9_-]{1,150}$/.test(transaction.originalTurnId)) {
          recoveredCaller.failedTurnOrigin = { messageId: transaction.originalTurnId, chatId: replay.chatId };
        }
        recoveryOutcomeStore().target(outcome.id, target.session.sessionId);
        target.session.failedTurnRecovery = { resultId: outcome.id, recoveryLogicalTurnId: turnId, recoveryAttempt: 0,
          originalTurnId: transaction.originalTurnId, turnId, caller: caller ? { ...caller } : recoveredCaller,
          ...(scheduledReplay ? { scheduleReplay: true as const } : {}) };
        const priorReply = pickTurnReplyTarget(ds.session, record.turnId);
        const replyTarget = replay?.replyTarget;
        const rootMessageId = replyTarget
          ? replyTarget.mode === 'plain' ? undefined : replyTarget.rootMessageId
          : priorReply?.rootMessageId ?? ds.session.rootMessageId;
        const senderOpenId = caller?.requestUserOpenId;
        const participants = senderOpenId ? priorReply?.participants ?? [{ openId: senderOpenId, isBot: false }] : undefined;
        const quoteOnly = replyTarget ? replyTarget.mode === 'quote' : priorReply?.quoteOnly;
        const updatedAt = new Date().toISOString();
        if (replay) {
          beginReplyTargetTurn(target, rootMessageId, turnId, updatedAt, {
            quoteOnly, senderOpenId, participants, synthetic: true, ...(record.silent ? { noAnswerRequired: true } : {}),
          });
        } else {
          target.session.replyTargets = { ...target.session.replyTargets,
            [turnId]: { ...priorReply, rootMessageId, senderOpenId, participants, updatedAt } };
        }
        target.activeInteractiveTurn = { turnId, caller: recoveredCaller, userPrompt: record.userPrompt };
        // A group cursor is meaningful only for replies anchored to a message.
        target.currentReplyTarget = target.scope === 'chat' && rootMessageId
          ? { rootMessageId, turnId, updatedAt, quoteOnly } : undefined;
        target.session.currentReplyTarget = target.currentReplyTarget
          ? { ...target.currentReplyTarget } : undefined;
        const codexAppInput = record.codexAppInput
          ? (({ clientUserMessageId: _oldId, ...input }) => input)(record.codexAppInput) : undefined;
        const input: CliTurnPayload = request.mode === 'fresh'
          ? buildFollowUpCliInput(record.userPrompt, target.session.sessionId, {
            larkAppId: target.larkAppId, chatId: target.chatId, cliId: target.session.cliId,
            locale: localeForBot(target.larkAppId), turnId, codexAppText: codexAppInput?.text,
            attachments: record.attachments,
            isRefork: true, freshConversation: true,
          })
          : {
            content: record.cliInput,
            ...(record.isFollowUp ? { isFollowUp: true as const } : {}),
            ...(codexAppInput ? { codexAppInput } : {}),
            ...(record.attachments?.length ? { attachments: structuredClone(record.attachments) } : {}),
            ...(record.localImages?.length ? { localImages: structuredClone(record.localImages) } : {}),
          };
        if (request.mode === 'fresh' && codexAppInput) {
          input.codexAppInput = { ...(input.codexAppInput ?? { text: codexAppInput.text }),
            ...(codexAppInput.localImages ? { localImages: structuredClone(codexAppInput.localImages) } : {}) };
        }
        if (request.mode === 'fresh' && record.localImages?.length && !input.localImages) {
          // buildFollowUpCliInput derives localImages only from attachments;
          // preserve a localImages-only Qoder follow-up explicitly.
          input.localImages = structuredClone(record.localImages);
        }
        store.updateSession(target.session);
        persistRecord();
        await prepareFailedTurnRecoveryIdentity(target, turnId);
        if (scheduledReplay && taskId) {
          assertScheduledReplayAuthority(target.session, turnId, getScheduleAuthorityRecord(taskId, target.larkAppId));
        }
        if (record.silent) armSilentScheduledTurn(target, turnId);
        // Synchronous final check + worker admission is the linearization edge.
        if (!allowed() || !originalActorAllowed()
          || (isCapacityFailure && (!capacityFailureStillCurrent(ds, record) || originalCapacityOutput(ds, record)))
          || transaction.cancelled || newerInput(ds, record, turnId)
          || (target !== ds && hasNewerTargetInput(target, turnId, freshTargetCreatedAt ?? Number.NaN))) {
          abandonUndispatched();
          return setState('cancelled');
        }
        const willUseLiveWorker = !!(target.worker && !target.worker.killed);
        const replayed = request.mode === 'retry'
          ? prepareHookEnvelopeForReplay({
            ds: target,
            content: input.content,
            turnId,
            hookEnvelope: record.hookEnvelope,
            willUseLiveWorker,
          })
          : undefined;
        const dispatchInput: CliTurnPayload = replayed
          ? { ...input, content: replayed.content, ...(replayed.hookEnvelope ? { hookEnvelope: replayed.hookEnvelope } : {}) }
          : input;
        // Silent and non-chat recoveries leave the latest visible card in place.
        const handoff = record.answersInChat === true && turnAnswersInChat(target, turnId)
          ? recoveryReplyCardHandoff(target, turnId) : undefined;
        let rejected = false;
        let deferred = false;
        ipcAttempted = true;
        const accepted = willUseLiveWorker
          ? sendWorkerInput(target, dispatchInput, turnId, {
            trustedCaller: recoveredCaller, atMostOnce: true,
            onDeferred: () => { deferred = true; handoff?.deferred(); },
          })
          : forkWorker(target, dispatchInput, { resume: request.mode === 'retry' && target.hasHistory,
            turnId, trustedCaller: recoveredCaller, atMostOnce: true }, {
            onAdmission: admission => {
              rejected = admission === 'rejected';
              if (admission === 'accepted') handoff?.accepted();
              else if (admission === 'deferred') { deferred = true; handoff?.deferred(); }
              else handoff?.rejected();
            },
          });
        if (!accepted || rejected) {
          if (!deferred) handoff?.rejected();
          return setState('dispatch_unknown');
        }
        if (willUseLiveWorker && !deferred) handoff?.accepted();
        rememberLastCliInput(target, record.userPrompt, dispatchInput, turnId);
        if (target.streamCardPending) advancePendingStreamingCardTurn(target);
        store.updateSession(target.session);
        return setState('accepted');
      } catch {
        if (!ipcAttempted) abandonUndispatched();
        // The stored attempting fence survives even if this write also fails.
        return settleDispatchUnknown();
      }
    });
  } finally {
    if (pending.get(key) === transaction) pending.delete(key);
  }
}
