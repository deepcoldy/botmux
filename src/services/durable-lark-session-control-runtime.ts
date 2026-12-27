import { createHash } from 'node:crypto';
import { localeForBot, t } from '../i18n/index.js';
import { normalizeRemoteRunnerBackendState } from '../adapters/backend/remote-runner-protocol.js';
import { LEGACY_TMATES_RESIDUAL_REASON, legacyTMatesResidualForRow } from '../core/legacy-tmates.js';
import type { DaemonSession } from '../core/types.js';
import { activeSessionKey, larkTransportEnabled, sessionAnchorId } from '../core/types.js';
import { readDurableSessionControlCanonical } from './durable-session-control-canonical.js';
import {
  closeBusyAlreadyConfirmed,
  type SessionCloseBusyState,
} from '../core/session-close-busy.js';
import { busyCloseRefreshToast } from '../im/lark/close-busy-confirm.js';
import type { Session } from '../types.js';
import {
  DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND,
  type DurableControlOperationRecord,
  type DurableCoordinationStore,
  type DurableJson,
  type DurableOutboxMessage,
  type DurableSessionRecord,
  type SessionLease,
} from './durable-coordination.js';
import {
  durableLarkOutboxMessage,
  isDiscardedLarkOutboxReceipt,
  parseDurableLarkOutboxRecord,
  type DurableLarkOutboxFallbackTarget,
} from './durable-lark-outbox.js';
import {
  durableInteractiveSessionControlPartition,
  durableLarkSessionControlPartition,
} from './durable-lark-session-control.js';
import type {
  DurableSessionControlDispatchOptions,
  DurableSessionControlReconcileResult,
} from './durable-session-control-dispatch.js';
import {
  armDurableCloseBeforeEffect,
  markDurableCloseEffectEntered,
  readDurableCloseEffectFence,
} from './durable-session-control-effect-fence.js';
import {
  DurableActiveTakeoverUnsupportedError,
  DurableSessionControlOwnerHandoffError,
} from './durable-session-control-errors.js';
import type { DurableSessionFacade } from './durable-session-facade.js';
import {
  canonicalPrimarySession,
  commitDurableLarkSessionControl,
  commitDurableLarkSessionControlAtomic,
  DURABLE_PRIMARY_CONTROL_LIMIT,
  parseDurablePrimarySessionRecord,
} from './durable-session-primary.js';
import { logger } from '../utils/logger.js';

interface CloseResult {
  ok: boolean;
  outcome?: 'closed' | 'closed_with_residual';
  alreadyClosed?: boolean;
  residual?: { reason?: string; taskId?: string };
  error?: string;
  taskId?: string;
}

type ResumeResult =
  | { ok: true; ds: DaemonSession; recoveryPending?: true }
  | { ok: false; error: string; activeSessionId?: string };

const TERMINAL_RESUME_REFUSALS = new Set([
  'anchor_occupied',
  'resume_start_failed',
  'workspace_retired',
  'legacy_tmates_retirement',
  'deferred_unmaterialized',
  'adopt_unsupported',
  'not_found',
  'not_closed',
  'resume_cancelled',
]);

/**
 * A control can briefly precede its canonical Session: the stream card goes
 * out while admission is still committing. A canonical Session still missing
 * this long after the control was written was never admitted or has been
 * removed, so the control can never apply; retrying it forever only floods the
 * log and holds its FIFO partition.
 */
const CANONICAL_SESSION_ADMISSION_HORIZON_MS = 5 * 60_000;

/**
 * A display toggle that keeps failing to reach its target mode is not worth
 * retrying forever: settle it as an explicit no-op once it exceeds its budget.
 */
const PRESENTATION_CONTROL_MAX_ATTEMPTS = 8;

/**
 * Maximum time a close operation may remain `ambiguous` with neither proof of
 * closure nor proof that the side-effect boundary was never crossed. Past this
 * horizon the control settles into a bounded refusal with a visible warning so
 * the partition FIFO is unblocked and the user can safely retry.
 */
export const AMBIGUOUS_CLOSE_SETTLEMENT_HORIZON_MS = 5 * 60_000;

// Leave headroom inside Lark's synchronous card callback budget. A timeout only
// keeps the pre-existing pending-card ACK; the durable card update continues.
const BUSY_CLOSE_TOAST_ACK_WAIT_MS = 1_000;
const BUSY_CLOSE_TOAST_POLL_MS = 20;

export interface DurableLarkSessionControlRuntimeOptions {
  larkAppId: string;
  privateCard: boolean;
  store: DurableCoordinationStore;
  facade(): DurableSessionFacade;
  listActiveSessions(): Iterable<DaemonSession>;
  findActiveSession(sessionId: string): DaemonSession | undefined;
  listPersistedSessions(): Session[];
  getPersistedSession(sessionId: string): Session | undefined;
  /** Import a canonical closed snapshot into this replica's local runtime store. */
  materializeClosedSession(session: Session): Session;
  /**
   * Claim and materialize a canonical active Session on this replica before a
   * lifecycle operation. The callback must cross the distributed Session lease
   * fence before installing any local runtime state.
   */
  takeOverActiveSession?(
    sessionKey: string,
    canonical: Session,
  ): Promise<Session | { kind: 'retry'; reason: string } | undefined>;
  canOperate(chatId: string, operatorOpenId: string): boolean;
  closeSession(sessionId: string): Promise<CloseResult>;
  resumeSession(sessionId: string): Promise<ResumeResult>;
  /** Execute an idempotent card-presentation action on the replica that owns
   * the live worker. The callback returns the same shape as handleCardAction. */
  handlePresentationControl?(data: DurableJson): Promise<unknown>;
  /** Process-level proof that the admitted provider worker is still usable. */
  isResumeReady?(session: DaemonSession): boolean;
  buildClosedCard(session: DaemonSession | Session): string | Promise<string>;
  /** Render the live status card. A guarded close supplies its exact busy
   *  snapshot so even non-visible queued work gets native confirmation. */
  buildActiveCard(session: DaemonSession, closeBusy?: SessionCloseBusyState): string;
  /** Hold the bot-turn mutation lease while re-reading the CURRENT session and
   *  invoking the supplied effect. The effect contains BOTH the close effect
   *  fence and closeSession, so no admission can cross the final busy check.
   *  A busy return means the effect was not invoked. */
  guardCloseEffect?(
    sessionId: string,
    effect: () => Promise<void>,
  ): Promise<SessionCloseBusyState | undefined>;
  buildPendingCard?(action: 'close' | 'resume', session: Session): string;
  closeResidualText(residual: { reason?: string; taskId?: string }): string;
  /** Route legacy retirement through its single delivery/ack owner instead of
   * also enqueueing an unacked generic durable-control notice. */
  reconcileLegacyTMatesRetirement?(sessionId: string): void;
  closeRefusedText(error: string, taskId?: string): string;
  resumeRefusedText(error: string, activeSessionId?: string, sessionId?: string): string;
  resumeReadinessPollMs?: number;
  resumeReadinessStabilityMs?: number;
  resumeReadinessTimeoutMs?: number;
  ambiguousCloseTimeoutMs?: number;
  onWarn?: (message: string) => void;
  now?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface DurableLarkSessionControlRuntime {
  ownedPartitionKeys(): string[];
  authorizeBeforeAck(data: unknown): Promise<boolean>;
  pendingCardBeforeAck(data: unknown): Promise<Record<string, unknown> | undefined>;
  /** Wait briefly for a busy close result so the original callback can return
   *  a real Lark toast. The card itself remains owned by the durable outbox. */
  busyCloseToastBeforeAck(operationId: string, waitMs?: number): Promise<string | undefined>;
  resolve: DurableSessionControlDispatchOptions['resolve'];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function closeSupersededByResume(
  canonical: DurableSessionRecord,
  operation: DurableControlOperationRecord | undefined,
): boolean {
  if (canonicalPrimarySession(canonical)?.status !== 'active') return false;
  const reconciliation = record(operation?.reconciliation);
  if (reconciliation?.kind === 'canonical_commit'
      && Number.isSafeInteger(reconciliation.canonicalRevision)
      && Number(reconciliation.canonicalRevision) >= 1) return true;
  // Compatibility for commits written before operation-level canonical proof
  // existed. New commits do not depend on this bounded history.
  const { controls } = parseDurablePrimarySessionRecord(canonical);
  if (!operation) return false;
  const closeIndex = controls.findIndex(entry => (
    entry.operationId === operation.operationId && entry.action === 'close'
  ));
  return closeIndex >= 0 && controls.slice(closeIndex + 1).some(entry => (
    entry.action === 'resume' && record(entry.result)?.status === 'active'
  ));
}

function closeHasUnprovenActiveOutcome(
  canonical: DurableSessionRecord,
  operation: DurableControlOperationRecord | undefined,
): boolean {
  if (canonicalPrimarySession(canonical)?.status !== 'active'
      || operation?.state !== 'completed'
      || record(operation.result)?.status !== 'closed'
      || closeSupersededByResume(canonical, operation)) return false;
  // A full control history with no matching close may already have trimmed the
  // only legacy ordering evidence. This is independent of wall-clock precision.
  const { controls } = parseDurablePrimarySessionRecord(canonical);
  return controls.length >= DURABLE_PRIMARY_CONTROL_LIMIT;
}

function presentationCardJson(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  const object = record(value);
  if (!object) return undefined;
  const shaped = record(object.card) ?? record(object.deferredCard);
  if (shaped) {
    const raw = shaped.type === 'raw' ? shaped.data : shaped;
    return typeof raw === 'string' ? raw : JSON.stringify(raw);
  }
  // Raw card responses are not wrapped until event-dispatcher ACK shaping.
  if (object.toast || object.afterAck) return undefined;
  return JSON.stringify(object);
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveControlOutboxFallbackTarget(
  controlRootId: string,
  session: Session,
): DurableLarkOutboxFallbackTarget | undefined {
  if (!larkTransportEnabled({ chatId: session.chatId })) return undefined;
  if (controlRootId.startsWith('om_')) {
    return { kind: 'reply', messageId: controlRootId, replyInThread: true };
  }
  if (controlRootId.startsWith('oc_')) {
    return session.chatId.startsWith('oc_')
      ? { kind: 'send', chatId: session.chatId }
      : undefined;
  }
  if (session.rootMessageId?.startsWith('om_')) {
    return { kind: 'reply', messageId: session.rootMessageId, replyInThread: true };
  }
  return undefined;
}

/** Daemon-facing lifecycle adapter; keeps the daemon itself as thin wiring. */
export function createDurableLarkSessionControlRuntime(
  options: DurableLarkSessionControlRuntimeOptions,
): DurableLarkSessionControlRuntime {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? abortableWait;
  const resumeReadinessPollMs = boundedInteger(
    options.resumeReadinessPollMs ?? 100,
    'resumeReadinessPollMs',
    10,
    5_000,
  );
  const resumeReadinessStabilityMs = boundedInteger(
    options.resumeReadinessStabilityMs ?? 750,
    'resumeReadinessStabilityMs',
    0,
    10_000,
  );
  const resumeReadinessTimeoutMs = boundedInteger(
    options.resumeReadinessTimeoutMs ?? 45_000,
    'resumeReadinessTimeoutMs',
    100,
    300_000,
  );
  const ambiguousCloseTimeoutMs = boundedInteger(
    options.ambiguousCloseTimeoutMs ?? AMBIGUOUS_CLOSE_SETTLEMENT_HORIZON_MS,
    'ambiguousCloseTimeoutMs',
    1_000,
    86_400_000,
  );

  const ownedPartitionKeys = (): string[] => {
    const partitions = new Set<string>();
    for (const ds of options.listActiveSessions()) {
      const canonicalKey = activeSessionKey(ds);
      if (ds.larkAppId === options.larkAppId
          && ds.session.status === 'active'
          && options.facade().ownsLease(canonicalKey)) {
        partitions.add(durableInteractiveSessionControlPartition(
          options.larkAppId,
          ds.session.sessionId,
        ));
        partitions.add(durableLarkSessionControlPartition(
          options.larkAppId,
          ds.session.sessionId,
        ));
      }
    }
    for (const session of options.listPersistedSessions()) {
      if (session.larkAppId === options.larkAppId && session.status === 'closed') {
        partitions.add(durableInteractiveSessionControlPartition(
          options.larkAppId,
          session.sessionId,
        ));
      }
    }
    return [...partitions];
  };

  /**
   * A first turn's card reaches the canonical record only with the turn's first
   * durable output, so while the opening turn is still starting the record may
   * have no streamCardId yet. Match by topic + Session id in that window (still
   * checking any live local card id), and enforce strict card match once the
   * record names a card.
   */
  const closeCardMatches = (session: Session, sessionId: string, cardMessageId: string): string | undefined => {
    if (session.streamCardId) {
      return session.streamCardId === cardMessageId ? undefined : 'card is not the canonical current card';
    }
    if (!cardMessageId.startsWith('om_')) return 'card id is not a message id';
    const local = options.findActiveSession(sessionId);
    if (local && local.larkAppId === options.larkAppId && local.session.status === 'active'
        && local.streamCardId?.startsWith('om_') && local.streamCardId !== cardMessageId) {
      return 'card is not the live current card';
    }
    return undefined;
  };

  const readCanonicalForControl = (rootId: string, sessionId: string) =>
    readDurableSessionControlCanonical({
      store: options.store,
      larkAppId: options.larkAppId,
      rootId,
      sessionId,
    });

  const authorizeBeforeAck = async (raw: unknown): Promise<boolean> => {
    const data = record(raw);
    const action = record(data?.action);
    const value = record(action?.value);
    const operator = record(data?.operator);
    const context = record(data?.context);
    const actionType = value?.action;
    const sessionId = value?.session_id;
    const rootId = value?.root_id;
    const operatorOpenId = operator?.open_id;
    const cardMessageId = context?.open_message_id ?? data?.open_message_id;
    const refuse = (reason: string): false => {
      logger.warn(
        `[card-action] durable control refused: app=${options.larkAppId} action=${String(actionType)} `
        + `session=${typeof sessionId === 'string' ? sessionId : '-'} reason=${reason}`,
      );
      return false;
    };
    if ((actionType !== 'close' && actionType !== 'resume' && actionType !== 'toggle_display')
        || typeof sessionId !== 'string'
        || typeof rootId !== 'string'
        || typeof operatorOpenId !== 'string'
        || typeof cardMessageId !== 'string'
        || options.privateCard
        || value?.visibility === 'private') return false;
    const { session } = await readCanonicalForControl(rootId, sessionId);
    if (!session) {
      if (actionType !== 'toggle_display'
          || (value?.target_display_mode !== 'hidden'
            && value?.target_display_mode !== 'screenshot')) return refuse('canonical Session is missing');
      const local = options.findActiveSession(sessionId);
      if (!local
          || local.larkAppId !== options.larkAppId
          || local.session.status !== 'active'
          || sessionAnchorId(local) !== rootId
          || local.streamCardId !== cardMessageId) return refuse('no live local target for this card');
      return options.canOperate(local.session.chatId, operatorOpenId);
    }
    if (session.larkAppId !== options.larkAppId) {
      return refuse('canonical Session belongs to another application');
    }
    if (session.sessionId !== sessionId) return refuse('canonical Session was replaced');
    if (actionType === 'close' && session.status !== 'active') return refuse('canonical Session is not active');
    if (actionType === 'resume' && session.status !== 'closed') return refuse('canonical Session is not closed');
    if (actionType === 'toggle_display'
        && (session.status !== 'active'
          || (value?.target_display_mode !== 'hidden'
            && value?.target_display_mode !== 'screenshot'))) {
      return refuse('display target is not applicable');
    }
    if (actionType === 'close') {
      const mismatch = closeCardMatches(session, sessionId, cardMessageId);
      if (mismatch) return refuse(mismatch);
    } else if (actionType === 'resume' && session.streamCardId !== cardMessageId) {
      return refuse('card is not the canonical current card');
    }
    // toggle_display is a SENSITIVE_CARD_ACTIONS member: the same canOperate
    // gate the card handler applies, moved before ACK so a click it would drop
    // never enters the durable lane (#2062 F2, defence in depth).
    return options.canOperate(session.chatId, operatorOpenId);
  };

  const pendingCardBeforeAck = async (
    raw: unknown,
  ): Promise<Record<string, unknown> | undefined> => {
    if (!options.buildPendingCard) return undefined;
    const data = record(raw);
    const action = record(data?.action);
    const value = record(action?.value);
    const operator = record(data?.operator);
    const context = record(data?.context);
    const actionType = value?.action;
    const sessionId = value?.session_id;
    const rootId = value?.root_id;
    const operatorOpenId = operator?.open_id;
    const cardMessageId = context?.open_message_id ?? data?.open_message_id;
    if ((actionType !== 'close' && actionType !== 'resume')
        || typeof sessionId !== 'string'
        || typeof rootId !== 'string'
        || typeof operatorOpenId !== 'string'
        || typeof cardMessageId !== 'string') return undefined;
    const { session } = await readCanonicalForControl(rootId, sessionId);
    if (!session
        || session.larkAppId !== options.larkAppId
        || session.sessionId !== sessionId
        || (actionType === 'close'
          ? closeCardMatches(session, sessionId, cardMessageId) !== undefined
          : session.streamCardId !== cardMessageId)
        || (actionType === 'close' && session.status !== 'active')
        || (actionType === 'resume' && session.status !== 'closed')
        || !options.canOperate(session.chatId, operatorOpenId)) return undefined;
    const card = record(JSON.parse(options.buildPendingCard(actionType, session)));
    if (!card) throw new Error('durable lifecycle pending card is invalid');
    return card;
  };

  const busyCloseToastBeforeAck = async (
    operationId: string,
    waitMs: number = BUSY_CLOSE_TOAST_ACK_WAIT_MS,
  ): Promise<string | undefined> => {
    if (!Number.isFinite(waitMs)) return undefined;
    const budget = Math.max(0, Math.min(BUSY_CLOSE_TOAST_ACK_WAIT_MS, waitMs));
    if (budget <= 0) return undefined;
    const deadline = Date.now() + budget;
    const readTimeout = Symbol('busy-close-read-timeout');
    const boundedRead = async <T>(read: () => Promise<T>): Promise<T | typeof readTimeout> => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return readTimeout;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          read(),
          new Promise<typeof readTimeout>(resolve => {
            timer = setTimeout(() => resolve(readTimeout), remaining);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const cardOutboxMessageId = `control_update_${createHash('sha256').update(operationId, 'utf8').digest('hex')}`;
    for (;;) {
      const operation = await boundedRead(() => options.store.readControlOperation(operationId));
      if (operation === readTimeout) return undefined;
      const operationResult = record(operation?.result);
      if (operation?.state === 'completed') {
        if (operationResult?.busyConfirmationRequired !== true
            || typeof operationResult.busyCloseToast !== 'string') return undefined;
        // A terminal row is not proof of a visible PATCH: deterministic
        // refusals settle as discarded, and abandoned rows have no Lark receipt.
        const cardOutbox = await boundedRead(() => options.store.readOutbox(cardOutboxMessageId));
        if (cardOutbox === readTimeout) return undefined;
        if (cardOutbox?.state === 'delivered') {
          const receipt = record(cardOutbox.receipt);
          return receipt?.provider === 'lark' && !isDiscardedLarkOutboxReceipt(receipt)
            ? operationResult.busyCloseToast
            : undefined;
        }
        if (cardOutbox
            && cardOutbox.state !== 'pending'
            && cardOutbox.state !== 'reserved'
            && cardOutbox.state !== 'attempting'
            && cardOutbox.state !== 'ambiguous') {
          return undefined;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(BUSY_CLOSE_TOAST_POLL_MS, remaining));
        timer.unref?.();
      });
    }
  };

  const resolve: DurableSessionControlDispatchOptions['resolve'] = async (control, context) => {
    const source = control.source ?? 'lark-card';
    const trustedHost = source === 'trusted-host';
    if (control.larkAppId !== options.larkAppId) {
      return { kind: 'ignored', reason: 'control belongs to another Lark application' };
    }
    const value = record(record(record(control.data)?.action)?.value);
    if (!trustedHost && source === 'lark-card'
        && (options.privateCard || record(value)?.visibility === 'private')) {
      return { kind: 'ignored', reason: 'private lifecycle cards are not durable yet' };
    }
    const {
      key: canonicalKey,
      record: canonicalRecord,
      session: canonicalSession,
    } = await readCanonicalForControl(control.rootId, control.sessionId);
    if (!canonicalSession || canonicalSession.larkAppId !== options.larkAppId) {
      if (now() - context.claim.event.createdAt < CANONICAL_SESSION_ADMISSION_HORIZON_MS) {
        throw new Error('durable lifecycle control canonical Session is unavailable');
      }
      const reason = 'canonical Session does not exist';
      return {
        kind: 'ignored',
        reason,
        settleExistingOperation: {
          result: {
            version: 1,
            type: 'botmux.lark.session-control-result',
            action: control.action,
            status: 'missing',
            applied: false,
            ignored: true,
            reason,
          } as unknown as DurableJson,
          evidence: {
            source: 'canonical-session',
            action: control.action,
            status: 'missing',
            reason,
          } as unknown as DurableJson,
        },
      };
    }
    const terminalIgnore = (reason: string) => ({
      kind: 'ignored' as const,
      reason,
      settleExistingOperation: {
        result: {
          version: 1,
          type: 'botmux.lark.session-control-result',
          action: control.action,
          status: canonicalSession.status,
          applied: false,
          ignored: true,
          reason,
        } as unknown as DurableJson,
        evidence: {
          source: 'canonical-session',
          action: control.action,
          status: canonicalSession.status,
          reason,
        } as unknown as DurableJson,
      },
    });
    // A closed Session may be replaced by a new logical Session at the same
    // conversation root. Controls for the retired session can never become
    // applicable again; settle them terminally so they cannot head-of-line
    // block newer controls.
    if (canonicalSession.sessionId !== control.sessionId) {
      return terminalIgnore('canonical Session was replaced');
    }
    let closeOperation: DurableControlOperationRecord | undefined;
    if (control.action === 'close' && canonicalRecord) {
      closeOperation = await options.store.readControlOperation(control.operationId);
      if (closeSupersededByResume(canonicalRecord, closeOperation)) {
        return terminalIgnore('close was superseded by a later resume');
      }
      if (closeHasUnprovenActiveOutcome(canonicalRecord, closeOperation)) {
        throw new Error('close replay cannot prove whether its canonical close committed');
      }
    }
    const isCompletedCloseReplay = control.action === 'close'
      && closeOperation?.state === 'completed'
      && record(closeOperation.result)?.status === 'closed';
    // A completed resume whose canonical commit landed before its output write
    // still owes commit replay. Let dispatch read that completed operation and
    // skip its effect; terminally ignoring it here would acknowledge the claim
    // without ever restoring the missing card output after a fresh resolve.
    const completedResume = control.action === 'resume' && canonicalSession.status === 'active'
      ? await options.store.readControlOperation(control.operationId)
      : undefined;
    const completedResumeResult = record(completedResume?.result);
    const canReplayCompletedResume = completedResume?.state === 'completed'
      && completedResume.sessionKey === canonicalKey
      && completedResumeResult?.version === 1
      && completedResumeResult.type === 'botmux.lark.session-control-result'
      && completedResumeResult.action === 'resume'
      && completedResumeResult.sessionId === control.sessionId
      && completedResumeResult.status === 'active';
    if (control.action === 'resume' && canonicalSession.status !== 'closed' && !canReplayCompletedResume) {
      return terminalIgnore('canonical Session is no longer closed');
    }
    if ((control.action === 'handoff' || control.action === 'terminalize_orphan')
        && canonicalSession.status !== 'active') {
      return terminalIgnore('canonical Session is no longer active');
    }
    if (control.action === 'close' && canonicalSession.status !== 'active'
        && canonicalSession.status !== 'closed') {
      return terminalIgnore('canonical Session cannot be closed');
    }
    if (control.action === 'toggle_display' && canonicalSession.status !== 'active') {
      // Settle any already-created control operation so the inbox row and
      // control ledger cannot diverge after the Session closes.
      return terminalIgnore('canonical Session is not active');
    }
    if (source === 'lark-card'
        && control.action !== 'toggle_display'
        && (control.action === 'close'
          ? closeCardMatches(canonicalSession, control.sessionId, control.cardMessageId) !== undefined
          : canonicalSession.streamCardId !== control.cardMessageId)) {
      return terminalIgnore(`${control.action} card no longer owns the canonical Session lifecycle`);
    }
    // toggle_display is gated twice already: before ACK (authorizeBeforeAck)
    // and by the card handler's SENSITIVE_CARD_ACTIONS check during execute,
    // whose refusal settles the control (see execute below).
    if (!trustedHost && control.action !== 'toggle_display'
        && !options.canOperate(canonicalSession.chatId, control.operatorOpenId)) {
      const existingOperation = closeOperation ?? completedResume
        ?? await options.store.readControlOperation(control.operationId);
      const reason = 'operator is not allowed to control this Session';
      return existingOperation && existingOperation.state !== 'completed'
        ? terminalIgnore(reason)
        : { kind: 'ignored', reason };
    }
    if (control.action === 'handoff'
        && options.facade().ownerId === control.retiringOwnerId) {
      throw new DurableSessionControlOwnerHandoffError(
        'retiring Session owner cannot consume its own handoff request',
      );
    }
    if (control.action === 'handoff' || control.action === 'terminalize_orphan') {
      return terminalIgnore(`${control.action} requires remote-runner lifecycle support`);
    }
    if (control.action !== 'toggle_display'
        && (canonicalSession.title?.startsWith('Adopt:') || canonicalSession.adoptedFrom)) {
      return terminalIgnore('adopted Sessions do not support durable lifecycle control');
    }

    let live = options.findActiveSession(control.sessionId);
    let persisted = options.getPersistedSession(control.sessionId);
    const preResolveLocalClosedJson = control.action === 'close'
      && canonicalSession.status === 'active'
      && persisted?.status === 'closed'
      ? JSON.stringify(persisted)
      : undefined;
    let ignorePreResolveLocalClosed = preResolveLocalClosedJson !== undefined;
    let deferNeverStartedRemoteClose = false;
    if (control.action === 'toggle_display' && !live) {
      if (context.claim.attempts <= 2) {
        throw new DurableSessionControlOwnerHandoffError(
          'active presentation target is owned by another replica',
        );
      }
      return terminalIgnore('stale presentation control no longer has a local active target');
    }
    if (control.action === 'toggle_display'
        && context.claim.attempts > PRESENTATION_CONTROL_MAX_ATTEMPTS) {
      return terminalIgnore('presentation control did not converge within its retry budget');
    }
    if (control.action === 'close' && canonicalSession.status === 'active') {
      if (!live) {
        const remote = normalizeRemoteRunnerBackendState(canonicalSession.remoteBackendState);
        const neverStartedRemote = remote?.generation === 0
          && !remote.remoteSessionId
          && !remote.agentThreadId;
        if (!isCompletedCloseReplay && neverStartedRemote) {
          deferNeverStartedRemoteClose = true;
        }
        // Prefix fallback may discover an active Session whose prior owner is
        // gone. Cross the same Session lease + Remote Runner takeover boundary
        // as a normal follow-up before exposing closeSession to local state.
        // While the old owner is still live this remains retryable; once its
        // lease expires, any replica can materialize and apply the control.
        // A stale local closed row from an earlier lifecycle is never proof
        // that a canonical-active Session is closed; only a completed close
        // replay may bypass takeover.
        if (!isCompletedCloseReplay && !deferNeverStartedRemoteClose) {
          let unsupportedTakeoverClosed = false;
          let takeover: Awaited<ReturnType<NonNullable<typeof options.takeOverActiveSession>>>;
          try {
            takeover = await options.takeOverActiveSession?.(canonicalKey, canonicalSession);
          } catch (error) {
            if (!(error instanceof DurableActiveTakeoverUnsupportedError)) throw error;
            // The lease was free, yet no replica can ever reattach this Session;
            // settle the close directly so it never retries forever.
            persisted = options.materializeClosedSession({
              ...structuredClone(canonicalSession),
              status: 'closed',
              closedAt: new Date(now()).toISOString(),
            });
            unsupportedTakeoverClosed = true;
            ignorePreResolveLocalClosed = false;
          }
          if (!unsupportedTakeoverClosed) {
            if (takeover && 'kind' in takeover && takeover.kind === 'retry') {
              throw new DurableSessionControlOwnerHandoffError(takeover.reason);
            }
            live = options.findActiveSession(control.sessionId);
            persisted = options.getPersistedSession(control.sessionId);
            if (persisted?.status !== 'closed') {
              ignorePreResolveLocalClosed = false;
            }
            if (!live || live.session.sessionId !== canonicalSession.sessionId) {
              throw new Error('active control target could not be taken over by this replica');
            }
          }
        }
      }
      if (source === 'lark-card' && live && live.streamCardId !== control.cardMessageId
          && (canonicalSession.streamCardId || live.streamCardId?.startsWith('om_'))) {
        return terminalIgnore('close card no longer owns the active Session lifecycle');
      }
    }
    const isStaleLocalClosedForActiveClose = (candidate: Session): boolean => {
      if (control.action !== 'close' || canonicalSession.status !== 'active') return false;
      if (ignorePreResolveLocalClosed && JSON.stringify(candidate) === preResolveLocalClosedJson) {
        return true;
      }
      if (canonicalSession.sessionContractRevision !== undefined
          && candidate.sessionContractRevision !== undefined
          && candidate.sessionContractRevision < canonicalSession.sessionContractRevision) {
        return true;
      }
      return false;
    };
    const localPersistedIsStaleForResume = control.action === 'resume'
      && !canReplayCompletedResume
      && canonicalSession.status === 'closed'
      && !live
      && (persisted === undefined
        || persisted.sessionId !== canonicalSession.sessionId
        || persisted.status !== 'closed'
        || persisted.closedAt !== canonicalSession.closedAt
        || persisted.sessionContractRevision !== canonicalSession.sessionContractRevision);
    const session = live?.session
      ?? (persisted && !isStaleLocalClosedForActiveClose(persisted) && !localPersistedIsStaleForResume
        ? persisted
        : undefined)
      ?? canonicalSession;
    const resumeBaselineState = control.action === 'resume'
      ? normalizeRemoteRunnerBackendState(canonicalSession.remoteBackendState)
      : undefined;
    const operationPayload = {
      version: 1,
      type: 'botmux.lark.session-control-operation',
      larkAppId: control.larkAppId,
      action: control.action,
      sessionId: control.sessionId,
      rootId: control.rootId,
      operatorOpenId: control.operatorOpenId,
      cardMessageId: control.cardMessageId,
      ...(control.action === 'toggle_display'
        ? { targetDisplayMode: record(value)?.target_display_mode }
        : {}),
    } as unknown as DurableJson;
    const effectiveCardMessageId = (source === 'lark-card' && control.action !== 'toggle_display')
      ? control.cardMessageId
      : canonicalSession.streamCardId;
    const shouldBuildCloseCard = control.action === 'close'
      && !options.privateCard
      && typeof effectiveCardMessageId === 'string'
      && effectiveCardMessageId.startsWith('om_');
    let closeCard: string | undefined;
    // A Remote Runner resume may briefly reactivate its local Session while the
    // replacement provider generation is still starting. If startup later
    // rolls back, worker readiness may already have repainted the clicked card
    // as active. Keep an exact closed projection ready so reconciliation can
    // restore the Resume button together with the canonical closed commit.
    let resumeRollbackCard: string | undefined;

    const hasReconciledLegacyTMatesRetirement = (): boolean => {
      if (!options.reconcileLegacyTMatesRetirement) return false;
      const current = options.getPersistedSession(control.sessionId) ?? session;
      return legacyTMatesResidualForRow(current) !== undefined;
    };
    const result = (
      status: 'closed' | 'active',
      cardJson?: string,
      extra: Record<string, unknown> = {},
    ): DurableJson => ({
      version: 1,
      type: 'botmux.lark.session-control-result',
      action: control.action,
      sessionId: control.sessionId,
      status,
      ...(cardJson ? { cardJson } : {}),
      // Reply at the end of the public topic even if the old card cannot be updated.
      ...(source === 'lark-command' && control.action === 'close' && status === 'closed'
        && !options.privateCard && session.chatType !== 'p2p' && session.scope !== 'chat'
        && control.rootId === session.rootMessageId && control.rootId.startsWith('om_')
        && !hasReconciledLegacyTMatesRetirement()
        ? { noticeText: t('card.status.session_closed', undefined, localeForBot(options.larkAppId)) }
        : {}),
      ...extra,
    }) as unknown as DurableJson;

    const ensureLifecycleCards = async (): Promise<void> => {
      if (shouldBuildCloseCard && closeCard === undefined) {
        closeCard = await options.buildClosedCard(live ?? session);
      }
      if (control.action === 'resume' && resumeRollbackCard === undefined) {
        resumeRollbackCard = await options.buildClosedCard(session);
      }
    };

    const observed = (
      reconcileResume = false,
    ): { result: DurableJson; evidence: DurableJson } | undefined => {
      const localPersisted = options.getPersistedSession(control.sessionId);
      const current = control.action === 'close' && canonicalSession.status === 'closed'
        ? (localPersisted?.status === 'closed' ? localPersisted : canonicalSession)
        : localPersisted;
      if (!current) return undefined;
      if (control.action === 'toggle_display') {
        const target = record(value)?.target_display_mode;
        const active = options.findActiveSession(control.sessionId);
        if (!active || (target !== 'hidden' && target !== 'screenshot')) return undefined;
        if (active.displayMode !== target) return undefined;
        return {
          result: result('active', options.buildActiveCard(active), { displayMode: target }),
          evidence: { source: 'active-session', status: 'active', displayMode: target },
        };
      }
      if (control.action === 'close' && current.status === 'closed') {
        if (isStaleLocalClosedForActiveClose(current)) return undefined;
        return {
          result: result('closed', closeCard),
          evidence: {
            source: localPersisted?.status === 'closed' ? 'session-store' : 'canonical-session',
            status: 'closed',
            ...(current.closedAt ? { closedAt: current.closedAt } : {}),
          },
        };
      }
      if (control.action === 'resume' && reconcileResume && current.status === 'closed') {
        return {
          result: result('closed', resumeRollbackCard, {
            applied: false,
            error: 'resume_start_failed',
            noticeText: options.resumeRefusedText('resume_start_failed'),
          }),
          evidence: {
            source: 'session-store',
            status: 'closed',
            recovery: 'rolled-back',
            ...(current.closedAt ? { closedAt: current.closedAt } : {}),
          },
        };
      }
      if (control.action === 'resume' && current.status === 'active') {
        const active = options.findActiveSession(control.sessionId);
        if (resumeBaselineState) {
          const recoveredState = normalizeRemoteRunnerBackendState(
            active?.session.remoteBackendState,
          );
          if (!active
              || !recoveredState
              || recoveredState.provider !== resumeBaselineState.provider
              || recoveredState.generation <= resumeBaselineState.generation
              || !recoveredState.remoteSessionId) return undefined;
        }
        if (!active || (options.isResumeReady && !options.isResumeReady(active))) return undefined;
        return {
          result: result('active', active ? options.buildActiveCard(active) : undefined),
          evidence: {
            source: 'session-store',
            status: 'active',
            ...(resumeBaselineState
              ? {
                  recovery: 'ready',
                  generation: active?.session.remoteBackendState?.generation,
                }
              : {}),
          },
        };
      }
      return undefined;
    };

    const waitForResumeReadiness = async (
      signal: AbortSignal,
    ): Promise<
      | { kind: 'completed'; result: DurableJson }
      | { kind: 'ambiguous'; error: string }
    > => {
      const deadline = now() + resumeReadinessTimeoutMs;
      let stableSince: number | undefined;
      for (;;) {
        if (signal.aborted) throw signal.reason;
        const recovered = observed(true);
        const status = record(recovered?.result)?.status;
        if (recovered && status === 'closed') {
          return { kind: 'completed', result: recovered.result };
        }
        if (recovered && status === 'active') {
          stableSince ??= now();
          if (now() - stableSince >= resumeReadinessStabilityMs) {
            return { kind: 'completed', result: recovered.result };
          }
        } else {
          stableSince = undefined;
        }
        const remaining = deadline - now();
        if (remaining <= 0) {
          return {
            kind: 'ambiguous',
            error: 'remote resume recovery readiness timed out',
          };
        }
        await wait(Math.min(resumeReadinessPollMs, remaining), signal);
      }
    };

    return {
      kind: 'target',
      target: {
        sessionKey: canonicalKey,
        operationPayload,
        ...(control.action === 'close'
          ? {
              prepareAttempt: async (nextAttempt, signal, lease) => {
                if (signal.aborted) throw signal.reason;
                await armDurableCloseBeforeEffect({
                  store: options.store,
                  operationId: control.operationId,
                  sessionKey: canonicalKey,
                  attempt: nextAttempt,
                  ownerId: lease.ownerId,
                  leaseEpoch: lease.epoch,
                  now: now(),
                });
              },
            }
          : {}),
        execute: async (signal, attempt) => {
          if (signal.aborted) {
            return { kind: 'not_applied', error: 'control claim aborted before effect' };
          }
          // Never reinterpret cancellation on an already-sent historical card
          // as a close after the session becomes idle. No new card emits this.
          if (control.action === 'close' && source === 'lark-card' && value?.busy_close_cancel === '1') {
            const current = options.findActiveSession(control.sessionId);
            if (current) {
              return {
                kind: 'completed',
                result: result('active', options.buildActiveCard(current), {
                  applied: false,
                  legacyBusyCloseCancelled: true,
                }),
              };
            }
            const already = observed();
            if (already) return { kind: 'completed', result: already.result };
            return { kind: 'not_applied', error: 'legacy busy-close cancellation target left this replica' };
          }
          await ensureLifecycleCards();
          if (signal.aborted) return { kind: 'not_applied', error: 'control claim aborted before effect' };
          // Card discovery/building runs only after dispatch acquired the
          // Session lease. Re-read after its await as local, non-lease writers
          // may still have advanced the canonical lifecycle in the meantime.
          const already = observed();
          if (already) return { kind: 'completed', result: already.result };
          if (deferNeverStartedRemoteClose) {
            const latestCanonical = canonicalPrimarySession(
              await options.store.readSession(canonicalKey),
            );
            if (signal.aborted) {
              return { kind: 'not_applied', error: 'control claim aborted before effect' };
            }
            const latestRemote = normalizeRemoteRunnerBackendState(
              latestCanonical?.remoteBackendState,
            );
            const stillNeverStarted = !options.findActiveSession(control.sessionId)
              && latestCanonical?.sessionId === control.sessionId
              && latestCanonical.status === 'active'
              && latestRemote?.generation === 0
              && !latestRemote.remoteSessionId
              && !latestRemote.agentThreadId;
            if (!stillNeverStarted) {
              if (latestCanonical?.sessionId === control.sessionId
                  && latestCanonical.status === 'closed') {
                return { kind: 'completed', result: result('closed', closeCard) };
              }
              return {
                kind: 'not_applied',
                error: 'unstarted remote target changed before effect',
              };
            }
            ignorePreResolveLocalClosed = false;
            persisted = options.materializeClosedSession({
              ...structuredClone(latestCanonical),
              status: 'closed',
              closedAt: new Date(now()).toISOString(),
            });
            return { kind: 'completed', result: result('closed', closeCard) };
          }
          if (control.action === 'toggle_display') {
            if (!options.handlePresentationControl) {
              return { kind: 'not_applied', error: 'presentation control is unavailable' };
            }
            const handled = await options.handlePresentationControl(control.data);
            if (signal.aborted) throw signal.reason;
            // The Lark ACK already went out on the receiving replica, so a
            // post-ACK continuation the handler returned must run here.
            const afterAck = record(handled)?.afterAck;
            if (typeof afterAck === 'function') {
              await (afterAck as () => Promise<void>)();
              if (signal.aborted) throw signal.reason;
            }
            const target = record(value)?.target_display_mode;
            const current = options.findActiveSession(control.sessionId);
            if (!current) {
              // The live owner moved while the handler ran: another replica
              // may still apply this click.
              return { kind: 'not_applied', error: 'presentation target left this replica' };
            }
            if (current.displayMode !== target) {
              // The handler declined (operator gate, stale card, busy PATCH,
              // closed transport, ...). Retrying the same click cannot change
              // that verdict, so settle it instead of blocking the partition's
              // FIFO (#2062 F2). No notice: the non-durable path is silent too.
              const mode = current.displayMode === 'hidden' || current.displayMode === 'screenshot'
                ? current.displayMode
                : undefined;
              return {
                kind: 'completed',
                result: result('active', undefined, {
                  applied: false,
                  ...(mode ? { displayMode: mode } : {}),
                }),
              };
            }
            // A raw/shaped card is the callback response the original ACK
            // never carried, so the outbox must deliver it. A `{ toast }`
            // reply means the handler already queued its own PATCH: carrying
            // a second card here would write the same message twice (#2062 F3).
            const cardJson = presentationCardJson(handled);
            return {
              kind: 'completed',
              result: result('active', cardJson, { displayMode: target }),
            };
          }
          if (control.action === 'resume' && !canReplayCompletedResume) {
            const currentRecord = await options.store.readSession(canonicalKey);
            if (signal.aborted) return { kind: 'not_applied', error: 'control claim aborted before effect' };
            const current = canonicalPrimarySession(currentRecord);
            const revisionChanged =
              current?.sessionContractRevision !== canonicalSession.sessionContractRevision;
            if (!current
                || current.sessionId !== control.sessionId
                || current.status !== 'closed'
                || revisionChanged) {
              return { kind: 'not_applied', error: 'resume target changed before effect' };
            }
            if (!options.findActiveSession(control.sessionId)) {
              const local = options.getPersistedSession(control.sessionId);
              const needsLocalClosedRefresh = !local
                || local.sessionId !== current.sessionId
                || local.status !== 'closed'
                || local.closedAt !== current.closedAt
                || local.sessionContractRevision !== current.sessionContractRevision;
              if (needsLocalClosedRefresh) {
                persisted = options.materializeClosedSession(structuredClone(current));
                if (persisted?.status !== 'closed') {
                  return {
                    kind: 'not_applied',
                    error: 'canonical closed Session could not be materialized locally',
                  };
                }
              }
            }
          }
          if (control.action === 'close') {
            const performClose = async () => {
              if (signal.aborted) {
                return { kind: 'not_applied' as const, error: 'control claim aborted before effect' };
              }
              try {
                await markDurableCloseEffectEntered({
                  store: options.store,
                  operationId: control.operationId,
                  sessionKey: canonicalKey,
                  attempt: attempt.attempt,
                  ownerId: attempt.ownerId,
                  leaseEpoch: attempt.leaseEpoch,
                  now: now(),
                });
              } catch (error) {
                return {
                  kind: 'not_applied' as const,
                  error: `close effect boundary could not be recorded: ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                };
              }
              if (signal.aborted) {
                return { kind: 'not_applied' as const, error: 'control claim aborted before effect' };
              }
              const closed = await options.closeSession(control.sessionId);
              if (closed.ok) {
                const residual = closed.outcome === 'closed_with_residual'
                  ? closed.residual
                  : undefined;
                const legacyTMatesRetirement = residual?.reason === LEGACY_TMATES_RESIDUAL_REASON
                  && options.reconcileLegacyTMatesRetirement !== undefined;
                if (legacyTMatesRetirement) {
                  // The legacy pump owns delivery + versioned acknowledgement.
                  // Enqueueing the same warning as generic durable noticeText would
                  // create a second, unacked delivery owner and replay it at boot.
                  options.reconcileLegacyTMatesRetirement!(control.sessionId);
                }
                return {
                  kind: 'completed' as const,
                  result: result(
                    'closed',
                    residual ? undefined : closeCard,
                    {
                      alreadyClosed: closed.alreadyClosed === true,
                      ...(residual
                        ? {
                            residual: residual as DurableJson,
                            ...(!legacyTMatesRetirement
                              ? { noticeText: options.closeResidualText(residual) }
                              : {}),
                          }
                        : {}),
                    },
                  ),
                };
              }
              const after = observed();
              if (after) return { kind: 'completed' as const, result: after.result };
              const stillActive = options.findActiveSession(control.sessionId);
              return {
                kind: 'completed' as const,
                result: result('active', stillActive ? options.buildActiveCard(stillActive) : undefined, {
                  applied: false,
                  error: closed.error ?? 'unknown',
                  ...(closed.taskId ? { taskId: closed.taskId } : {}),
                  noticeText: options.closeRefusedText(closed.error ?? 'unknown', closed.taskId),
                }),
              };
            };
            const guardClose = source === 'lark-card' && !closeBusyAlreadyConfirmed(value)
              ? options.guardCloseEffect
              : undefined;
            if (guardClose) {
              let outcome: Awaited<ReturnType<typeof performClose>> | undefined;
              const busy = await guardClose(control.sessionId, async () => {
                outcome = await performClose();
              });
              if (busy) {
                const current = options.findActiveSession(control.sessionId);
                if (!current) {
                  const after = observed();
                  if (after) return { kind: 'completed' as const, result: after.result };
                  return { kind: 'not_applied' as const, error: 'busy close target left this replica' };
                }
                return {
                  kind: 'completed',
                  result: result('active', options.buildActiveCard(current, busy), {
                    applied: false,
                    busyConfirmationRequired: true,
                    busyCloseToast: busyCloseRefreshToast(busy, localeForBot(options.larkAppId)),
                  }),
                };
              }
              if (!outcome) throw new Error('guarded close finished without an outcome');
              return outcome;
            }
            return performClose();
          }
          const resumed = await options.resumeSession(control.sessionId);
          if (resumed.ok) {
            if (resumed.recoveryPending === true) {
              return waitForResumeReadiness(signal);
            }
            return {
              kind: 'completed',
              result: result(
                'active',
                options.buildActiveCard(resumed.ds),
                { recoveryPending: resumed.recoveryPending === true },
              ),
            };
          }
          const after = observed();
          if (after) return { kind: 'completed', result: after.result };
          if (TERMINAL_RESUME_REFUSALS.has(resumed.error)) {
            const closed = options.getPersistedSession(control.sessionId);
            if (!closed || closed.status !== 'closed') {
              return {
                kind: 'ambiguous',
                error: `resume refusal left an unproven Session state: ${resumed.error}`,
              };
            }
            return {
              kind: 'completed',
              result: result('closed', resumeRollbackCard, {
                applied: false,
                error: resumed.error,
                noticeText: options.resumeRefusedText(
                  resumed.error,
                  resumed.activeSessionId,
                  control.sessionId,
                ),
              }),
            };
          }
          const reconciledAfterFailure = observed(true);
          if (reconciledAfterFailure) {
            return { kind: 'completed', result: reconciledAfterFailure.result };
          }
          return {
            kind: 'ambiguous',
            error: `resume result requires reconciliation: ${resumed.error}`,
          };
        },
        reconcile: async (signal, ambiguous): Promise<DurableSessionControlReconcileResult> => {
          // For close, card construction is best-effort output: a throwing
          // closed-card builder must not prevent the fence/clock reconciliation
          // or the bounded ambiguity terminal (which releases the FIFO). Resume
          // keeps the original fail-and-retry behavior so its recovery card can
          // still be produced on a later attempt.
          if (control.action === 'close') {
            try {
              await ensureLifecycleCards();
            } catch (cardError) {
              logger.warn(
                `[durable-control] close ${control.sessionId.substring(0, 8)} lifecycle card build failed during reconcile: ${
                  cardError instanceof Error ? cardError.message : String(cardError)
                }`,
              );
            }
          } else {
            await ensureLifecycleCards();
          }
          if (signal.aborted) throw signal.reason;
          if (control.action === 'toggle_display') {
            const reconciled = observed();
            return reconciled
              ? { kind: 'completed', ...reconciled }
              : {
                  kind: 'not_applied',
                  error: 'presentation target mode is not installed',
                  evidence: { source: 'active-session', status: 'active' },
                };
          }
          if (control.action === 'close') {
            const reconciled = observed(true);
            if (reconciled) return { kind: 'completed', ...reconciled };
            const fence = await readDurableCloseEffectFence(options.store, {
              operationId: control.operationId,
              sessionKey: canonicalKey,
            });
            if (signal.aborted) throw signal.reason;
            if (fence.kind === 'present'
                && fence.fence.attempt === ambiguous.attempts
                && fence.fence.phase === 'before_effect'
                // The fence must have been written by the exact attempt generation
                // that was fenced into `ambiguous`. Matching only the attempt number
                // would let a same-numbered attempt on another owner/epoch (zombie
                // continuation or rolling-upgrade mixed versions) be falsely proved
                // not-applied and replayed into a second close.
                && fence.fence.attemptOwnerId !== undefined
                && fence.fence.attemptEpoch !== undefined
                && fence.fence.attemptOwnerId === ambiguous.attemptOwnerId
                && fence.fence.attemptEpoch === ambiguous.attemptEpoch) {
              return {
                kind: 'not_applied',
                error: 'close attempt crashed before crossing the side-effect boundary',
                evidence: {
                  source: 'close-effect-fence',
                  action: 'close',
                  status: 'active',
                  attempt: ambiguous.attempts,
                  phase: 'before_effect',
                },
              };
            }
            let currentTime: number | undefined;
            if (typeof options.store.readStoreTime === 'function') {
              try {
                currentTime = await options.store.readStoreTime();
              } catch {
                currentTime = undefined;
              }
            } else {
              currentTime = now();
            }
            if (signal.aborted) throw signal.reason;
            if (currentTime !== undefined
                && Number.isSafeInteger(currentTime)
                && Number.isSafeInteger(ambiguous.updatedAt)
                && ambiguous.updatedAt > 0
                && currentTime - ambiguous.updatedAt >= ambiguousCloseTimeoutMs) {
              const fenceTag = fence.kind === 'present'
                ? `${fence.fence.phase}@${fence.fence.attempt}`
                : fence.kind;
              const alertMessage = `[durable-control] close ${control.sessionId.substring(0, 8)} operation ${control.operationId} remained ambiguous for ${currentTime - ambiguous.updatedAt}ms (attempt=${ambiguous.attempts}, fence=${fenceTag}); settling as bounded refusal so user can retry`;
              logger.warn(alertMessage);
              options.onWarn?.(alertMessage);
              const stillActive = options.findActiveSession(control.sessionId);
              // Card serialization must not defeat the bounded terminal: a
              // throwing active-card builder still leaves the notice and the
              // refusal result, so the partition FIFO is released.
              let timeoutCardJson: string | undefined;
              if (stillActive) {
                try {
                  timeoutCardJson = options.buildActiveCard(stillActive);
                } catch (cardError) {
                  logger.warn(
                    `[durable-control] close ${control.sessionId.substring(0, 8)} active card build failed during ambiguous timeout: ${
                      cardError instanceof Error ? cardError.message : String(cardError)
                    }`,
                  );
                  timeoutCardJson = undefined;
                }
              }
              return {
                kind: 'completed',
                result: result('active', timeoutCardJson, {
                  applied: false,
                  error: 'close_ambiguous_timeout',
                  noticeText: options.closeRefusedText('close_ambiguous_timeout'),
                }),
                evidence: {
                  source: 'ambiguous-timeout',
                  action: 'close',
                  status: 'active',
                  attempt: ambiguous.attempts,
                  ambiguousSince: ambiguous.updatedAt,
                  timeoutMs: ambiguousCloseTimeoutMs,
                  fence: fenceTag,
                },
              };
            }
            return { kind: 'unknown', error: 'backend cannot yet prove the lifecycle outcome' };
          }
          const reconciled = await waitForResumeReadiness(signal);
          if (reconciled.kind !== 'completed') {
            return { kind: 'unknown', error: reconciled.error };
          }
          const status = record(reconciled.result)?.status;
          if (status !== 'active' && status !== 'closed') {
            return { kind: 'unknown', error: 'reconciled resume result has an invalid status' };
          }
          return {
            kind: 'completed',
            result: reconciled.result,
            evidence: {
              source: 'session-store',
              status,
              recovery: status === 'active' ? 'ready' : 'rolled-back',
            },
          };
        },
        commit: async (rawResult, signal, lease) => {
          if (signal.aborted) throw signal.reason;
          const parsed = record(rawResult);
          const status = parsed?.status;
          if (parsed?.version !== 1
              || parsed.type !== 'botmux.lark.session-control-result'
              || parsed.action !== control.action
              || parsed.sessionId !== control.sessionId
              || (status !== 'closed' && status !== 'active')
              || (control.action === 'close'
                && status !== 'closed'
                && !(status === 'active' && parsed.applied === false))
              || (control.action === 'resume'
                && status !== 'active'
                && !(status === 'closed' && parsed.applied === false))
              || (control.action === 'toggle_display'
                && (status !== 'active'
                  || (parsed.applied !== false
                    && parsed.displayMode !== 'hidden' && parsed.displayMode !== 'screenshot')))
              || (parsed.cardJson !== undefined && typeof parsed.cardJson !== 'string')
              || (parsed.noticeText !== undefined && typeof parsed.noticeText !== 'string')
              || (parsed.busyCloseToast !== undefined && typeof parsed.busyCloseToast !== 'string')) {
            throw new Error('durable lifecycle control result is invalid');
          }
          const releaseControlLeases = async (committedLease?: SessionLease): Promise<void> => {
            try {
              await options.facade().releaseLease(canonicalKey);
            } catch {
              // Best-effort cleanup after commit; never mask commit completion or
              // skip the fallback store lease release below.
            }
            if (committedLease
                && (committedLease.sessionKey !== lease.sessionKey
                  || committedLease.ownerId !== lease.ownerId
                  || committedLease.epoch !== lease.epoch)) {
              try {
                await options.store.releaseSessionLease(committedLease);
              } catch {
                // Best-effort cleanup after commit.
              }
            }
            try {
              await options.store.releaseSessionLease(lease);
            } catch {
              // Best-effort cleanup after commit.
            }
          };
          const shouldReleaseControlLeases = (): boolean =>
            status !== 'active' || !options.findActiveSession(control.sessionId);

          // Completed resume replays and bounded close refusals (`status:'active',
          // applied:false`, e.g. the ambiguous timeout) carry frozen active
          // results. Re-read canonical under the Session lease so a concurrent
          // close, replacement, or deletion can never be resurrected by a stale
          // active snapshot from resolve().
          let latestActiveCanonical: Session | undefined;
          if (canReplayCompletedResume
              || (control.action === 'close' && status === 'active' && parsed.applied === false)) {
            const latestCanonicalRecord = await options.store.readSession(canonicalKey);
            if (signal.aborted) throw signal.reason;
            const latestCanonical = canonicalPrimarySession(latestCanonicalRecord);
            if (!latestCanonical
                || latestCanonical.sessionId !== control.sessionId
                || latestCanonical.status === 'closed') {
              await releaseControlLeases();
              return;
            }
            if (latestCanonical.status === 'active') {
              latestActiveCanonical = latestCanonical;
            }
          }
          const persisted = options.getPersistedSession(control.sessionId);
          if (control.action === 'close' && status === 'closed'
              && options.store.commitControlOperationCanonical) {
            const [operation, currentRecord] = await Promise.all([
              options.store.readControlOperation(control.operationId),
              options.store.readSession(canonicalKey),
            ]);
            if (signal.aborted) throw signal.reason;
            if (!currentRecord) throw new Error('durable control canonical Session is missing');
            if (closeSupersededByResume(currentRecord, operation)) {
              // A later active resume owns this lifecycle. Never release its
              // same-owner lease and never emit the retired close projection.
              return;
            }
            if (closeHasUnprovenActiveOutcome(currentRecord, operation)) {
              throw new Error('close replay cannot prove whether its canonical close committed');
            }
            const canonical = canonicalPrimarySession(currentRecord)!;
            // A replay whose current canonical record is closed always rebases
            // on that exact snapshot. A stale local closed row is not evidence.
            // Only the initial canonical-active close uses its local effect snapshot.
            const current = canonical.status === 'closed' ? canonical : persisted;
            if (!current || current.status !== status) {
              throw new Error('local Session state does not match the completed control result');
            }
            const digest = createHash('sha256').update(control.operationId, 'utf8').digest('hex');
            const outbox: DurableOutboxMessage[] = [];
            const fallbackTarget = resolveControlOutboxFallbackTarget(control.rootId, current);
            if (typeof parsed.noticeText === 'string' && parsed.noticeText && fallbackTarget) {
              outbox.push({
                ...durableLarkOutboxMessage({
                  messageId: `control_notice_${digest}`,
                  sessionKey: canonicalKey,
                  larkAppId: options.larkAppId,
                  target: fallbackTarget,
                  content: parsed.noticeText,
                  msgType: 'text',
                  providerUuid: `bcn_${digest.slice(0, 40)}`,
                  createdAt: context.claim.event.createdAt,
                  visibleAt: now(),
                }),
                ...(source === 'lark-command'
                  ? { fifoLane: DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND }
                  : {}),
              });
            }
            if (larkTransportEnabled({ chatId: current.chatId })
                && typeof parsed.cardJson === 'string' && parsed.cardJson
                && typeof effectiveCardMessageId === 'string'
                && effectiveCardMessageId.startsWith('om_')) {
              outbox.push(durableLarkOutboxMessage({
                messageId: `control_update_${digest}`,
                sessionKey: canonicalKey,
                larkAppId: options.larkAppId,
                target: { kind: 'update', messageId: effectiveCardMessageId },
                content: parsed.cardJson,
                msgType: 'interactive',
                providerUuid: `bct_${digest.slice(0, 40)}`,
                createdAt: context.claim.event.createdAt,
                visibleAt: now(),
              }));
            }
            const committed = await commitDurableLarkSessionControlAtomic({
              store: options.store,
              lease,
              current: currentRecord,
              control,
              session: current,
              result: rawResult,
              outbox,
            });
            if (committed.kind !== 'written') {
              throw new Error(`canonical control commit failed: ${committed.kind}`);
            }
            if (shouldReleaseControlLeases()) {
              await releaseControlLeases();
            }
            if (signal.aborted) throw signal.reason;
            return;
          }
          let fallbackCloseCanonical = canonicalSession;
          if (control.action === 'close' && status === 'closed'
              && !options.store.commitControlOperationCanonical) {
            const [operation, latestRecord] = await Promise.all([
              options.store.readControlOperation(control.operationId),
              options.store.readSession(canonicalKey),
            ]);
            if (signal.aborted) throw signal.reason;
            if (latestRecord && closeSupersededByResume(latestRecord, operation)) return;
            if (latestRecord && closeHasUnprovenActiveOutcome(latestRecord, operation)) {
              throw new Error('close replay cannot prove whether its canonical close committed');
            }
            fallbackCloseCanonical = latestRecord
              ? canonicalPrimarySession(latestRecord) ?? canonicalSession
              : canonicalSession;
          }
          // A commit-only replay is anchored on the canonical snapshot:
          // - completed resume replays anchor on the re-read canonical active
          //   (takeover replicas may not have a local row, and stale local
          //   closed rows must never be promoted);
          // - completed close replays after canonical closed commit anchor on
          //   canonical closed when this replica has no closed local row yet,
          //   so missing close card/notice outbox writes still complete.
          const current = canReplayCompletedResume
            ? latestActiveCanonical
            : control.action === 'close' && status === 'closed' && fallbackCloseCanonical.status === 'closed'
              ? fallbackCloseCanonical
              : control.action === 'close' && status === 'active' && parsed.applied === false
                  && latestActiveCanonical?.status === 'active'
                ? (persisted?.status === 'active' && persisted.sessionId === control.sessionId
                  ? persisted
                  : latestActiveCanonical)
                : persisted;
          if (!current || current.status !== status) {
            throw new Error('local Session state does not match the completed control result');
          }
          const committed = await commitDurableLarkSessionControl({
            facade: options.facade(),
            control,
            session: current,
            result: rawResult,
          });
          if (committed.kind !== 'committed') {
            throw new Error(`canonical control commit failed: ${committed.kind}`);
          }
          try {
            if (signal.aborted) throw signal.reason;
            const digest = createHash('sha256').update(control.operationId, 'utf8').digest('hex');
            const cardOutboxMessageId = `control_update_${digest}`;
            if (control.action === 'resume' && status === 'active') {
              // The result's cardJson was captured by the readiness wait before
              // this commit. A deterministic outbox row is the output already
              // accepted for this operation, so it must win on EVERY replay —
              // including a replica with the persisted active row but no hydrated
              // in-memory owner. Rebuilding drifted live state under the same
              // outbox id would otherwise turn recovery into a payload conflict.
              let cardPayloadReused = false;
              const priorCard = await options.store.readOutbox(cardOutboxMessageId);
              if (signal.aborted) throw signal.reason;
              if (priorCard) {
                try {
                  const priorEnvelope = parseDurableLarkOutboxRecord(priorCard);
                  if (priorEnvelope.larkAppId === options.larkAppId
                      && priorEnvelope.target.kind === 'update'
                      && priorEnvelope.target.messageId === effectiveCardMessageId
                      && priorEnvelope.msgType === 'interactive'
                      && priorEnvelope.providerUuid === `bct_${digest.slice(0, 40)}`
                      && typeof priorEnvelope.content === 'string'
                      && priorEnvelope.content) {
                    parsed.cardJson = priorEnvelope.content;
                    cardPayloadReused = true;
                  }
                } catch (error) {
                  logger.warn(
                    `[durable-control] resume ${control.sessionId.substring(0, 8)} reuse prior card outbox failed: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                }
              }
              const active = options.findActiveSession(control.sessionId);
              if (active?.session.sessionId === control.sessionId) {
                // Remote resume keeps automatic worker cards silent until the
                // canonical active commit. Release that presentation gate only
                // after RDS is authoritative; the outbox update below then owns
                // the first active projection.
                active.suppressRecoveryCard = undefined;
                if (!cardPayloadReused) {
                  // First commit only: a usage-limit deadline (or another card
                  // state transition) can land after the readiness snapshot while
                  // the provisional rebuild intentionally suppresses timer PATCHes.
                  // Refresh now so the outbox carries the latest active state.
                  try {
                    const freshCardJson = options.buildActiveCard(active);
                    if (typeof freshCardJson === 'string' && freshCardJson) {
                      parsed.cardJson = freshCardJson;
                    }
                  } catch (error) {
                    logger.warn(
                      `[durable-control] resume ${control.sessionId.substring(0, 8)} rebuild active card at commit failed: ${
                        error instanceof Error ? error.message : String(error)
                      }`,
                    );
                  }
                }
              }
            }
            const fallbackTarget = resolveControlOutboxFallbackTarget(control.rootId, current);
            const enqueue = async (message: ReturnType<typeof durableLarkOutboxMessage>, label: string) => {
              if (signal.aborted) throw signal.reason;
              const enqueued = await options.store.enqueueOutbox({ lease: committed.lease, message });
              if (signal.aborted) throw signal.reason;
              if (enqueued.kind === 'conflict' || enqueued.kind === 'stale_lease') {
                throw new Error(`durable control ${label} output failed: ${enqueued.kind}`);
              }
            };
            const closeCommandFeedback = source === 'lark-command'
              && control.action === 'close' && status === 'closed';
            const enqueueNotice = async () => {
              if (typeof parsed.noticeText === 'string' && parsed.noticeText && fallbackTarget) {
                await enqueue({
                  ...durableLarkOutboxMessage({
                    messageId: `control_notice_${digest}`,
                    sessionKey: canonicalKey,
                    larkAppId: options.larkAppId,
                    target: fallbackTarget,
                    content: parsed.noticeText,
                    msgType: 'text',
                    providerUuid: `bcn_${digest.slice(0, 40)}`,
                    createdAt: context.claim.event.createdAt,
                    visibleAt: now(),
                  }),
                  ...(closeCommandFeedback
                    ? { fifoLane: DURABLE_OUTBOX_FIFO_LANE_LARK_CLOSE_COMMAND }
                    : {}),
                }, 'notice');
              }
            };
            // A completed close's feedback must not be fenced behind an optional
            // old-card PATCH that can stay ambiguous. Other controls retain their order.
            const noticeBeforeCard = control.action === 'close' && status === 'closed';
            if (noticeBeforeCard) await enqueueNotice();
            if (larkTransportEnabled({ chatId: current.chatId })
                && typeof parsed.cardJson === 'string' && parsed.cardJson
                && typeof effectiveCardMessageId === 'string'
                && effectiveCardMessageId.startsWith('om_')) {
              await enqueue(durableLarkOutboxMessage({
                messageId: cardOutboxMessageId,
                sessionKey: canonicalKey,
                larkAppId: options.larkAppId,
                target: { kind: 'update', messageId: effectiveCardMessageId },
                content: parsed.cardJson,
                msgType: 'interactive',
                providerUuid: `bct_${digest.slice(0, 40)}`,
                createdAt: context.claim.event.createdAt,
                visibleAt: now(),
              }), 'card');
            }
            if (!noticeBeforeCard) await enqueueNotice();
          } finally {
            if (shouldReleaseControlLeases()) {
              await releaseControlLeases(committed.lease);
            }
          }
        },
      },
    };
  };

  return {
    ownedPartitionKeys,
    authorizeBeforeAck,
    pendingCardBeforeAck,
    busyCloseToastBeforeAck,
    resolve,
  };
}
