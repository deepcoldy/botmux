import { createHash } from 'node:crypto';

import {
  DISPATCH_LAUNCH_ADMISSION_SCHEMA_VERSION,
  DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION,
  dispatchLaunchHasDirectoryOverride,
  dispatchLaunchIdentityDigest,
  dispatchLaunchRequiresSourceProof,
  evaluateDispatchLaunchPolicy,
  resolveDispatchLaunchOverride,
  type DispatchLaunchFailure,
  type DispatchLaunchIdentityV1,
  type DispatchLaunchOperationV1,
  type DispatchLaunchPrepareRequestV1,
  type DispatchLaunchStartRequestV1,
} from './dispatch-launch-contract.js';
import type { DispatchLaunchAdmissionStore } from './dispatch-launch-admission-store.js';
import type { DispatchLaunchOperationStore } from './dispatch-launch-operation-store.js';
import { logger } from '../utils/logger.js';

export const DISPATCH_LAUNCH_PROVIDER_IDEMPOTENCY_MS = 60 * 60_000;

/**
 * Typed error thrown by `ensureWorker` when the synchronous pre-fork capacity
 * fence observes `liveCount >= maxLiveWorkers` (e.g. after a live cap reduction
 * during async setup) and no eligible idle worker can be safely reclaimed.
 */
export class DispatchLaunchCapacityUnavailableError extends Error {
  constructor(message = 'target has no launch capacity before fork') {
    super(message);
    this.name = 'DispatchLaunchCapacityUnavailableError';
  }
}

export type DispatchLaunchSessionEvidence =
  | { kind: 'absent' }
  | { kind: 'unstarted'; sessionId: string }
  | { kind: 'started'; sessionId: string; workerGeneration?: number }
  | { kind: 'uncertain'; sessionId: string; reason: string }
  | { kind: 'conflict'; reason: string };

export interface DispatchLaunchTargetConfig {
  larkAppId: string;
  cliId: string;
  model?: string;
  reasoningEffort?: import('../services/codex-reasoning-effort.js').CodexReasoningEffort;
  policy?: import('./dispatch-launch-contract.js').DispatchLaunchPolicyV1;
}

export interface DispatchLaunchTargetDependencies {
  target: DispatchLaunchTargetConfig;
  /** Optional live target snapshot getter so `prepare` and `start` evaluate
   *  override resolution, policy, and launch identity from the same live
   *  `BotConfig` generation after hot reloads. */
  resolveLiveTarget?(): {
    target: DispatchLaunchTargetConfig;
    resolveIdentity(targetDefaults?: boolean): DispatchLaunchIdentityV1;
  };
  operationStore: DispatchLaunchOperationStore;
  admissionStore: DispatchLaunchAdmissionStore;
  now(): Date;
  resolveIdentity(targetDefaults?: boolean): DispatchLaunchIdentityV1;
  /** Live policy source; undefined is authoritative when the getter is injected. */
  resolvePolicy?(): DispatchLaunchTargetConfig['policy'];
  resolveWorkingDir(chatId: string): Promise<string | undefined> | string | undefined;
  resolveTopicStart?(operation: DispatchLaunchOperationV1, sourceOpenId: string):
    Promise<{ ok: true; workingDir: string } | DispatchLaunchFailure>;
  resolveRequestedWorkingDir?(
    operation: DispatchLaunchOperationV1,
    sourceOpenId: string,
    chatType: 'group' | 'p2p',
  ): Promise<{ ok: true; workingDir: string } | DispatchLaunchFailure>;
  resolveChatType(chatId: string): Promise<'group' | 'p2p' | undefined>;
  /**
   * Optional fast-path check indicating live worker cap is disabled (`<= 0`).
   * When true, `prepare` skips scanning disk reservation stores.
   */
  isCapacityUnlimited?(): boolean;
  capacityAvailable(input?: {
    reservedSlots: number;
    reservedSessionIds?: ReadonlyArray<string>;
    excludeSessionId?: string;
  }): boolean;
  /**
   * Optional start-phase capacity reclaim hook invoked under the target
   * mutation gate before committing admission and creating launch side effects.
   * When omitted, `start` falls back to `capacityAvailable`.
   */
  ensureLaunchCapacity?(input?: { excludeSessionId?: string }): Promise<boolean> | boolean;
  /**
   * Inspect target session ownership and real runtime evidence by
   * `dispatchId`, `rootMessageId`, `chatId`, and `targetLarkAppId`. Used before
   * cancelling on `CAPACITY_UNAVAILABLE` so only provably unstarted sessions
   * are closed and already-started sessions are recovered or marked unknown.
   */
  inspectLaunchSession?(operation: DispatchLaunchOperationV1): DispatchLaunchSessionEvidence;
  resolveSourceOpenId(chatId: string, sourceLarkAppId: string): Promise<string>;
  /** Authorize the target-app-scoped source bot identity only. */
  authorizeTalk(chatId: string, sourceOpenId: string, sourceLarkAppId: string, sourceProofVerified: boolean): {
    allowed: boolean;
    reason: string;
    quotaKey?: string;
    grantChatId?: string;
  };
  consumeQuotaOnce(input: {
    receiptId: string;
    quotaKey: string;
    grantChatId?: string;
    sourceOpenId: string;
  }): Promise<{ allow: boolean }>;
  ensureRoot(input: {
    operation: DispatchLaunchOperationV1;
    providerUuid: string;
  }): Promise<string>;
  readDirectWorkerGeneration?(operation: StartingOperation): number | undefined;
  settleDirectFailure?(operation: DispatchLaunchOperationV1): Promise<void>;
  verifyDirectBinding?(operation: DispatchLaunchOperationV1, rootMessageId: string): boolean;
  ensureSession(input: {
    operation: DispatchLaunchOperationV1;
    rootMessageId: string;
    sourceOpenId: string;
  }): Promise<{ sessionId: string }>;
  ensureWorker(input: {
    operation: StartingOperation;
    rootMessageId: string;
    sessionId: string;
    sourceOpenId: string;
  }): Promise<{ kickoffTurnId: string; workerGeneration: number }>;
  isLaunchSessionActive?(operation: Extract<DispatchLaunchOperationV1, { state: 'awaiting_proof' }>): boolean;
  onRecoveryError?(dispatchId: string, error: unknown): void;
  cancelSession?(dispatchId: string, sessionId?: string): Promise<boolean | void>;
}

export interface DispatchLaunchPrepareAuthority {
  /** True only after the target verifies the per-source-app IPC proof. */
  sourceProofVerified?: boolean;
}

export type DispatchLaunchTargetResult =
  | { ok: true; operation: DispatchLaunchOperationV1 }
  | DispatchLaunchFailure;

type StartingOperation = Extract<DispatchLaunchOperationV1, { state: 'starting' }>;

function stableId(prefix: string, dispatchId: string): string {
  return `${prefix}_${createHash('sha256').update(dispatchId).digest('hex').slice(0, 32)}`;
}

function fail(errorCode: DispatchLaunchFailure['errorCode'], message: string): DispatchLaunchFailure {
  return { ok: false, errorCode, message };
}

function terminal(operation: DispatchLaunchOperationV1): boolean {
  return ['failed', 'cancelled', 'delivery_unknown'].includes(operation.state);
}

function expired(operation: DispatchLaunchOperationV1, now: Date): boolean {
  return Date.parse(operation.expiresAt) <= now.getTime();
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// These reasons are independently computable by the legacy union-less talk
// gate. Any union-derived or future unknown reason requires a persisted proof.
const UNPROVEN_LEGACY_TALK_REASONS = new Set([
  'allowedUser', 'oncall', 'peer', 'teamMember', 'allowedChatGroup', 'open',
  'chatGrant', 'globalGrant', 'meetingInviter', 'p2pOpen',
]);

function admissionSourceProofCompatible(
  operation: DispatchLaunchOperationV1,
  admission: { talkReason?: string },
): boolean {
  return operation.sourceProofVerified === true
    || UNPROVEN_LEGACY_TALK_REASONS.has(admission.talkReason ?? '');
}

/** Target-authoritative prepare/start state machine. External effects are injected for tests. */
export function createDispatchLaunchTargetCoordinator(deps: DispatchLaunchTargetDependencies) {
  /** Dispatch ids currently inside `start` (from reclaim through worker fork)
   *  so a concurrent `prepare` cannot steal a freshly freed slot between
   *  reclaim/commit and `forkWorker`. */
  const activeStartReservations = new Set<string>();

  const countReservedLaunchSlots = (excludeDispatchId?: string):
    | { ok: true; reservedSlots: number; reservedSessionIds: string[] }
    | { ok: false; reason: string } => {
    const now = deps.now();
    const reservedWithoutSession = new Set<string>();
    const reservedWithSession = new Map<string, string>();
    let authorizedReceipts: ReturnType<DispatchLaunchAdmissionStore['listAuthorized']>;
    try {
      authorizedReceipts = deps.admissionStore.listAuthorized();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(`[dispatch-launch] admission reservation scan failed (fail-closed): ${reason}`);
      return { ok: false, reason };
    }
    for (const receipt of authorizedReceipts) {
      if (receipt.dispatchId === excludeDispatchId) continue;
      let op: DispatchLaunchOperationV1 | undefined;
      try { op = deps.operationStore.get(receipt.dispatchId); }
      catch (error) {
        logger.warn(
          `[dispatch-launch] skipping unreadable operation ${receipt.dispatchId} during reservation scan: `
          + `${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!op || terminal(op) || op.state === 'awaiting_proof' || expired(op, now)) continue;
      if ('targetSessionId' in op && op.targetSessionId) {
        reservedWithSession.set(receipt.dispatchId, op.targetSessionId);
      } else {
        reservedWithoutSession.add(receipt.dispatchId);
      }
    }
    // Committed `starting` operations survive transient errors and daemon
    // restarts until their worker forks or the operation expires/fails.
    let recoverableOps: ReturnType<DispatchLaunchOperationStore['listRecoverable']>;
    try {
      recoverableOps = deps.operationStore.listRecoverable();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(`[dispatch-launch] operation reservation scan failed (fail-closed): ${reason}`);
      return { ok: false, reason };
    }
    for (const op of recoverableOps) {
      if (op.dispatchId === excludeDispatchId || op.owner !== 'target') continue;
      if (op.state !== 'starting' || op.workerGeneration || op.unstartedCleanupPending === true || expired(op, now)) continue;
      if (op.targetSessionId) {
        reservedWithoutSession.delete(op.dispatchId);
        reservedWithSession.set(op.dispatchId, op.targetSessionId);
      } else if (!reservedWithSession.has(op.dispatchId)) {
        reservedWithoutSession.add(op.dispatchId);
      }
    }
    for (const dispatchId of activeStartReservations) {
      if (dispatchId === excludeDispatchId || reservedWithSession.has(dispatchId)) continue;
      reservedWithoutSession.add(dispatchId);
    }
    return {
      ok: true,
      reservedSlots: reservedWithoutSession.size,
      reservedSessionIds: [...reservedWithSession.values()],
    };
  };

  const checkPrepareCapacity = (dispatchId: string): boolean => {
    if (deps.isCapacityUnlimited?.()) {
      return deps.capacityAvailable({ reservedSlots: 0 });
    }
    const reservation = countReservedLaunchSlots(dispatchId);
    if (!reservation.ok) return false;
    return deps.capacityAvailable({
      reservedSlots: reservation.reservedSlots,
      reservedSessionIds: reservation.reservedSessionIds,
    });
  };

  const stripStartingMarkers = (operation: DispatchLaunchOperationV1): DispatchLaunchOperationV1 => {
    if (operation.state !== 'starting' || !operation.unstartedCleanupPending) return operation;
    const { unstartedCleanupPending: _pendingCleanup, ...rest } = operation;
    return rest;
  };

  const failOperation = (
    operation: DispatchLaunchOperationV1,
    errorCode: DispatchLaunchFailure['errorCode'],
  ): DispatchLaunchOperationV1 => {
    if (terminal(operation)) return operation;
    const base = stripStartingMarkers(operation);
    const failed = deps.operationStore.transition({
      dispatchId: operation.dispatchId,
      expectedState: operation.state,
      next: { ...base, state: errorCode === 'DELIVERY_UNKNOWN' ? 'delivery_unknown' : 'failed', errorCode, updatedAt: deps.now().toISOString() } as DispatchLaunchOperationV1,
    });
    const admission = deps.admissionStore.get(operation.dispatchId);
    if (admission?.state === 'authorized') {
      deps.admissionStore.release(operation.dispatchId, deps.now().toISOString());
    }
    return failed;
  };

  const prepare = async (
    request: DispatchLaunchPrepareRequestV1,
    authority: DispatchLaunchPrepareAuthority = {},
  ): Promise<DispatchLaunchTargetResult> => {
    if (request.targetLarkAppId !== deps.target.larkAppId) return fail('BAD_REQUEST', 'target app id mismatch');

    const existing = deps.operationStore.get(request.dispatchId);
    if (Date.parse(request.expiresAt) <= deps.now().getTime()) {
      if (
        existing
        && !terminal(existing)
        && (existing.state !== 'awaiting_proof' || deps.isLaunchSessionActive?.(existing) === false)
      ) {
        failOperation(existing, existing.state === 'awaiting_proof' ? 'DELIVERY_UNKNOWN' : 'OPERATION_EXPIRED');
      }
      return fail('OPERATION_EXPIRED', 'operation has expired');
    }
    const initial: DispatchLaunchOperationV1 = {
      schemaVersion: DISPATCH_LAUNCH_OPERATION_SCHEMA_VERSION,
      dispatchId: request.dispatchId,
      owner: 'target',
      ...(request.directProtocol ? { directProtocol: request.directProtocol } : {}),
      sourceLarkAppId: request.source.larkAppId,
      sourceSessionId: request.source.sessionId,
      sourceTurnId: request.source.turnId,
      ...(request.source.callerUnionId ? { callerUnionId: request.source.callerUnionId } : {}),
      ...(authority.sourceProofVerified === true ? { sourceProofVerified: true as const } : {}),
      targetLarkAppId: request.targetLarkAppId,
      chatId: request.chatId,
      kickoff: request.kickoff,
      requestedOverride: request.requestedOverride,
      createdAt: existing?.createdAt ?? deps.now().toISOString(),
      updatedAt: deps.now().toISOString(),
      expiresAt: request.expiresAt,
      state: 'preparing',
    };
    const created = deps.operationStore.create(initial).operation;
    if (created.state === 'prepared' || created.state === 'root_reserved' || created.state === 'starting' || created.state === 'awaiting_proof' || terminal(created)) {
      return { ok: true, operation: created };
    }
    if (dispatchLaunchRequiresSourceProof(created) && created.sourceProofVerified !== true) {
      failOperation(created, 'UNAUTHORIZED_SOURCE');
      return fail('UNAUTHORIZED_SOURCE', created.directProtocol ? 'direct launch requires verified source app proof' : 'directory override launch requires verified source app proof');
    }

    const targetDefaults = request.requestedOverride === null;
    // Read one live target snapshot when supplied so override resolution,
    // policy evaluation, and identity derivation cannot split across a hot reload.
    const live = deps.resolveLiveTarget?.();
    const liveTarget = live ? live.target : deps.target;
    // An injected getter is authoritative even when the live policy is absent;
    // falling back to the boot snapshot on undefined would revive a removed policy.
    const targetPolicy = live
      ? liveTarget.policy
      : (deps.resolvePolicy ? deps.resolvePolicy() : deps.target.policy);
    const resolveIdentity = live ? live.resolveIdentity : deps.resolveIdentity;
    if (targetDefaults && (!dispatchLaunchHasDirectoryOverride(created.kickoff.payload) || request.source.callerUnionId)) {
      failOperation(created, 'BAD_REQUEST');
      return fail('BAD_REQUEST', 'target defaults require an authenticated directory override without caller delegation');
    }
    if (targetDefaults && (targetPolicy || created.kickoff.payload.topicStart?.shared) &&
        (!targetPolicy?.enabled || !targetPolicy.allowedSourceAppIds.includes(request.source.larkAppId))) {
      failOperation(created, 'POLICY_DENIED');
      return fail('POLICY_DENIED', !targetPolicy ? 'dispatchLaunchPolicy is not configured'
        : !targetPolicy.enabled ? 'dispatchLaunchPolicy is disabled' : 'source is not in dispatchLaunchPolicy.allowedSourceAppIds');
    }
    const resolved = request.requestedOverride === null ? { ok: true as const, effective: null } : resolveDispatchLaunchOverride({
      cliId: liveTarget.cliId, requested: request.requestedOverride,
      targetModel: liveTarget.model, targetReasoningEffort: liveTarget.reasoningEffort,
    });
    if (!resolved.ok) { failOperation(created, resolved.errorCode); return resolved; }
    let identity: DispatchLaunchIdentityV1;
    try { identity = resolveIdentity(targetDefaults); }
    catch (error) { failOperation(created, 'UNSUPPORTED_HARNESS'); return fail('UNSUPPORTED_HARNESS', error instanceof Error ? error.message : String(error)); }
    // Directory selection is authorized by the target's existing /repo check.
    // An explicit model override additionally requires the managed launch policy.
    const policy = resolved.effective === null
      ? { ok: true as const, policyDigest: identity.policyDigest }
      : evaluateDispatchLaunchPolicy({
        policy: targetPolicy, sourceLarkAppId: request.source.larkAppId, effective: resolved.effective,
      });
    if (!policy.ok) { failOperation(created, policy.errorCode); return policy; }
    if (identity.policyDigest !== policy.policyDigest) {
      failOperation(created, 'POLICY_CHANGED');
      return fail('POLICY_CHANGED', 'resolved launch identity does not match target policy');
    }

    const existingAdmission = deps.admissionStore.get(request.dispatchId);
    if (created.state === 'preparing' && existingAdmission) {
      if (existingAdmission.state === 'authorized') {
        const receipt = existingAdmission;
        const receiptMatches = receipt.sourceLarkAppId === request.source.larkAppId
          && receipt.sourceSessionId === request.source.sessionId
          && receipt.sourceTurnId === request.source.turnId
          && receipt.callerUnionId === request.source.callerUnionId
          && typeof receipt.sourceOpenId === 'string'
          && (receipt.chatType === 'group' || receipt.chatType === 'p2p')
          && typeof receipt.talkReason === 'string'
          && typeof receipt.workingDir === 'string' && receipt.workingDir.length > 0
          && receipt.chatId === request.chatId
          && receipt.targetLarkAppId === request.targetLarkAppId
          && receipt.policyDigest === policy.policyDigest
          && sameJson(receipt.effectiveOverride, resolved.effective)
          && sameJson(receipt.launchIdentity, identity);
        if (!receiptMatches) {
          failOperation(created, 'OPERATION_CONFLICT');
          return fail('OPERATION_CONFLICT', 'admission receipt does not match the prepared launch authority');
        }
        if (!admissionSourceProofCompatible(created, receipt)) {
          failOperation(created, 'UNAUTHORIZED_SOURCE');
          return fail('UNAUTHORIZED_SOURCE', 'admission requires verified source app proof');
        }
        const prepared = deps.operationStore.transition({
          dispatchId: request.dispatchId, expectedState: 'preparing',
          next: { ...created, state: 'prepared', effectiveOverride: resolved.effective, launchIdentity: identity, updatedAt: deps.now().toISOString() },
        });
        return { ok: true, operation: prepared };
      }
      failOperation(created, 'OPERATION_CONFLICT');
      return fail('OPERATION_CONFLICT', `admission receipt is already ${existingAdmission.state}`);
    }

    if (!checkPrepareCapacity(request.dispatchId)) {
      failOperation(created, 'CAPACITY_UNAVAILABLE');
      return fail('CAPACITY_UNAVAILABLE', 'target has no launch capacity');
    }
    const chatType = await deps.resolveChatType(request.chatId);
    if (!chatType) { failOperation(created, 'TARGET_CHAT_UNSUPPORTED'); return fail('TARGET_CHAT_UNSUPPORTED', 'target chat type cannot be confirmed'); }

    let sourceOpenId: string;
    try { sourceOpenId = await deps.resolveSourceOpenId(request.chatId, request.source.larkAppId); }
    catch { failOperation(created, 'TARGET_NOT_IN_CHAT'); return fail('TARGET_NOT_IN_CHAT', 'source identity cannot be bound in target chat'); }
    const talk = deps.authorizeTalk(
      request.chatId, sourceOpenId, request.source.larkAppId, created.sourceProofVerified === true,
    );
    if (!talk.allowed) { failOperation(created, 'UNAUTHORIZED_SOURCE'); return fail('UNAUTHORIZED_SOURCE', 'source bot is not allowed to talk to target'); }

    const topic = request.kickoff.payload.topicStart
      ? await deps.resolveTopicStart?.(created, sourceOpenId) ?? fail('PROTOCOL_UNSUPPORTED', 'target does not support topic starts')
      : undefined;
    if (topic && !topic.ok) { failOperation(created, topic.errorCode); return topic; }
    const requestedDir = !topic && request.kickoff.payload.workingDir
      ? await deps.resolveRequestedWorkingDir?.(created, sourceOpenId, chatType) ?? fail('PROTOCOL_UNSUPPORTED', 'target does not support working directory overrides')
      : undefined;
    if (requestedDir && !requestedDir.ok) { failOperation(created, requestedDir.errorCode); return requestedDir; }
    const workingDir = topic
      ? topic.workingDir
      : requestedDir
        ? requestedDir.workingDir
        : await deps.resolveWorkingDir(request.chatId);
    if (!workingDir) { failOperation(created, 'WORKDIR_REQUIRED'); return fail('WORKDIR_REQUIRED', 'target has no concrete working directory'); }

    // Re-check synchronously after async lookups with zero intervening awaits
    // so concurrent `prepare` calls cannot both claim the last reclaimable slot,
    // and duplicate concurrent retries for the same dispatchId stay idempotent.
    const latest = deps.operationStore.get(request.dispatchId);
    if (latest && (latest.state === 'prepared' || latest.state === 'root_reserved'
      || latest.state === 'starting' || latest.state === 'awaiting_proof' || terminal(latest))) {
      return { ok: true, operation: latest };
    }
    if (!checkPrepareCapacity(request.dispatchId)) {
      failOperation(created, 'CAPACITY_UNAVAILABLE');
      return fail('CAPACITY_UNAVAILABLE', 'target has no launch capacity');
    }

    deps.admissionStore.authorize({
      schemaVersion: DISPATCH_LAUNCH_ADMISSION_SCHEMA_VERSION, dispatchId: request.dispatchId, state: 'authorized',
      sourceLarkAppId: request.source.larkAppId, sourceSessionId: request.source.sessionId,
      sourceTurnId: request.source.turnId, ...(request.source.callerUnionId ? { callerUnionId: request.source.callerUnionId } : {}),
      sourceOpenId, chatType, talkReason: talk.reason, ...(talk.quotaKey ? { quotaKey: talk.quotaKey } : {}),
      ...(talk.grantChatId ? { grantChatId: talk.grantChatId } : {}), chatId: request.chatId,
      targetLarkAppId: request.targetLarkAppId, policyDigest: policy.policyDigest,
      effectiveOverride: resolved.effective, launchIdentity: identity,
      talkAuthorizationReceiptId: stableId('talk', request.dispatchId),
      quotaReceiptId: stableId('quota', request.dispatchId), workingDir,
      capacityReservationId: stableId('capacity', request.dispatchId),
      createdAt: existingAdmission?.createdAt ?? deps.now().toISOString(),
    }, created.directProtocol);
    const prepared = deps.operationStore.transition({
      dispatchId: request.dispatchId, expectedState: ['created', 'preparing'],
      next: { ...created, state: 'prepared', effectiveOverride: resolved.effective, launchIdentity: identity, updatedAt: deps.now().toISOString() },
    });
    return { ok: true, operation: prepared };
  };

  const settleWorkerAttempt = (operation: StartingOperation): DispatchLaunchOperationV1 => {
    const generation = operation.workerGeneration
      ?? (operation.directProtocol ? deps.readDirectWorkerGeneration?.(operation) : undefined);
    if (!generation || !Number.isSafeInteger(generation) || generation < 1) return failOperation(operation, 'DELIVERY_UNKNOWN');
    return deps.operationStore.transition({
      dispatchId: operation.dispatchId, expectedState: 'starting',
      next: { ...operation, state: 'awaiting_proof', workerGeneration: generation, updatedAt: deps.now().toISOString() } as DispatchLaunchOperationV1,
    });
  };

  const failCapacityUnavailable = async (op: DispatchLaunchOperationV1): Promise<DispatchLaunchTargetResult> => {
    const persistUnstartedCleanupPending = (current: DispatchLaunchOperationV1): DispatchLaunchOperationV1 => {
      if (current.state !== 'starting' || current.unstartedCleanupPending === true || current.workerGeneration !== undefined) {
        return current;
      }
      return deps.operationStore.transition({
        dispatchId: current.dispatchId,
        expectedState: 'starting',
        next: {
          ...current,
          unstartedCleanupPending: true,
          updatedAt: deps.now().toISOString(),
        } as DispatchLaunchOperationV1,
      });
    };

    const runUnstartedCleanup = async (
      current: DispatchLaunchOperationV1,
      sessionId: string,
    ): Promise<DispatchLaunchTargetResult> => {
      // Persist the "confirmed unstarted, pending cleanup" checkpoint BEFORE
      // running cleanup so a crash mid-cleanup or a cleanup refusal on `direct`
      // / `topicStart` never falls into `settleWorkerAttempt` -> DELIVERY_UNKNOWN
      // and never re-injects kickoff on retry or recover.
      const marked = persistUnstartedCleanupPending(current);
      if (deps.cancelSession) {
        let cleaned: boolean | void;
        try {
          cleaned = await deps.cancelSession(marked.dispatchId, sessionId);
        } catch (error) {
          logger.warn(
            `[dispatch-launch] cleanup of unstarted session ${sessionId} failed for ${marked.dispatchId}: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          return fail('INTERNAL_ERROR', 'failed to clean up unstarted dispatch launch session');
        }
        if (cleaned === false) {
          logger.warn(`[dispatch-launch] cleanup refused for unstarted session ${sessionId} (${marked.dispatchId}); preserving retry`);
          return fail('INTERNAL_ERROR', 'failed to clean up unstarted dispatch launch session');
        }
      }
      return { ok: true, operation: failOperation(marked, 'CAPACITY_UNAVAILABLE') };
    };

    if (deps.inspectLaunchSession) {
      const evidence = deps.inspectLaunchSession(op);
      const unknownErrorCode = op.state === 'prepared' && !op.directProtocol
        ? 'OPERATION_CONFLICT' as const
        : 'DELIVERY_UNKNOWN' as const;
      if (evidence.kind === 'started') {
        const validGen = typeof evidence.workerGeneration === 'number'
          && Number.isSafeInteger(evidence.workerGeneration)
          && evidence.workerGeneration >= 1
          ? evidence.workerGeneration
          : undefined;
        const directGen = op.state === 'starting' && op.directProtocol
          ? deps.readDirectWorkerGeneration?.({ ...op, targetSessionId: op.targetSessionId ?? evidence.sessionId })
          : undefined;
        const settledGen = op.directProtocol ? directGen : validGen;
        if (op.state === 'starting' && op.rootMessageId && settledGen && op.unstartedCleanupPending !== true) {
          const kickoffTurnId = op.kickoffTurnId ?? (op.directProtocol ? op.rootMessageId : op.sourceTurnId);
          const reconciled = deps.operationStore.transition({
            dispatchId: op.dispatchId,
            expectedState: 'starting',
            next: {
              ...stripStartingMarkers(op),
              state: 'awaiting_proof',
              targetSessionId: op.targetSessionId ?? evidence.sessionId,
              kickoffTurnId,
              workerGeneration: settledGen,
              updatedAt: deps.now().toISOString(),
            } as DispatchLaunchOperationV1,
          });
          return { ok: true, operation: reconciled };
        }
        return { ok: true, operation: failOperation(op, unknownErrorCode) };
      }
      if (evidence.kind === 'uncertain') {
        logger.warn(`[dispatch-launch] preserving session ${evidence.sessionId} on capacity failure for ${op.dispatchId}: ${evidence.reason}`);
        return { ok: true, operation: failOperation(op, unknownErrorCode) };
      }
      if (evidence.kind === 'conflict') {
        logger.warn(`[dispatch-launch] refusing session cleanup on capacity failure for ${op.dispatchId}: ${evidence.reason}`);
        return { ok: true, operation: failOperation(op, unknownErrorCode) };
      }
      if (evidence.kind === 'unstarted') {
        return await runUnstartedCleanup(op, evidence.sessionId);
      }
      return { ok: true, operation: failOperation(op, 'CAPACITY_UNAVAILABLE') };
    }
    if (op.state === 'starting' && op.targetSessionId) {
      return await runUnstartedCleanup(op, op.targetSessionId);
    }
    return { ok: true, operation: failOperation(op, 'CAPACITY_UNAVAILABLE') };
  };

  const advance = async (
    request: DispatchLaunchStartRequestV1,
    phase: 'reserve-root' | 'start',
  ): Promise<DispatchLaunchTargetResult> => {
    let operation = deps.operationStore.get(request.dispatchId);
    if (!operation) return fail('OPERATION_NOT_FOUND', 'operation does not exist');
    if (phase === 'reserve-root' && !operation.directProtocol) return fail('OPERATION_CONFLICT', 'reserve-root requires direct orchestration');
    if (terminal(operation) || operation.state === 'awaiting_proof') return { ok: true, operation };
    if (operation.state !== 'prepared' && operation.state !== 'root_reserved' && operation.state !== 'starting') return fail('OPERATION_CONFLICT', `operation is ${operation.state}`);
    if (request.kickoffDigest !== operation.kickoff.digest
        || request.policyDigest !== operation.launchIdentity.policyDigest
        || request.launchIdentityDigest !== dispatchLaunchIdentityDigest(operation.launchIdentity)) {
      return fail('OPERATION_CONFLICT', 'start request does not match prepared operation');
    }
    if (phase === 'reserve-root' && operation.state !== 'prepared') return { ok: true, operation };
    if (phase === 'start' && operation.directProtocol && operation.state === 'prepared') {
      return fail('OPERATION_CONFLICT', 'direct launch requires a reserved root before start');
    }
    // An earlier attempt proved no worker was forked (e.g. pre-fork capacity
    // refusal) but cleanup of its unstarted session did not finish. Retries and
    // recovery must ONLY verify ownership and retry cleanup — never enter
    // `settleWorkerAttempt` and never re-inject kickoff.
    if (operation.state === 'starting' && operation.unstartedCleanupPending === true) {
      return await failCapacityUnavailable(operation);
    }
    // A durable worker checkpoint is evidence about an external effect, not a
    // fresh authorization request. Settle it before expiry, live identity, or
    // topic/directory revalidation can rewrite that history. Without a worker
    // generation the first topic kickoff may have been accepted, so its exact
    // delivery state is unknowable and it must never be injected again.
    if (operation.state === 'starting' && operation.kickoffTurnId
        && (operation.directProtocol || operation.kickoff.payload.topicStart || operation.workerGeneration)) {
      return { ok: true, operation: settleWorkerAttempt(operation) };
    }
    if (dispatchLaunchRequiresSourceProof(operation) && operation.sourceProofVerified !== true) {
      operation = failOperation(operation, 'UNAUTHORIZED_SOURCE');
      return { ok: true, operation };
    }
    const liveStart = deps.resolveLiveTarget?.();
    if (operation.kickoff.payload.topicStart?.shared) {
      const currentPolicy = liveStart
        ? liveStart.target.policy
        : (deps.resolvePolicy ? deps.resolvePolicy() : deps.target.policy);
      if (!currentPolicy?.enabled || !currentPolicy.allowedSourceAppIds.includes(operation.sourceLarkAppId)) {
        // Persist the terminal operation, but return a concrete failure envelope
        // so the source/CLI labels this as a fresh start refusal (stage=start)
        // and keeps the actionable reason instead of collapsing it to a resume.
        failOperation(operation, 'POLICY_DENIED');
        return fail('POLICY_DENIED', !currentPolicy ? 'dispatchLaunchPolicy is not configured'
          : !currentPolicy.enabled ? 'dispatchLaunchPolicy is disabled'
          : 'source is not in dispatchLaunchPolicy.allowedSourceAppIds');
      }
    }
    if (expired(operation, deps.now())) {
      operation = failOperation(operation, 'OPERATION_EXPIRED');
      return { ok: true, operation };
    }
    let currentIdentity: DispatchLaunchIdentityV1;
    try { currentIdentity = (liveStart ? liveStart.resolveIdentity : deps.resolveIdentity)(operation.requestedOverride === null); }
    catch {
      // A persisted starting row may already own a root, session, or worker
      // attempt. Without its generation checkpoint we cannot prove delivery;
      // keep both sides uncertain and retry-safe rather than source-only failed.
      if (operation.state === 'starting') {
        operation = failOperation(operation, 'DELIVERY_UNKNOWN');
        return { ok: true, operation };
      }
      if (operation.directProtocol) failOperation(operation, 'LAUNCH_IDENTITY_CHANGED');
      return fail('LAUNCH_IDENTITY_CHANGED', 'target launch identity is unavailable');
    }
    if (dispatchLaunchIdentityDigest(currentIdentity) !== request.launchIdentityDigest) {
      if (operation.state === 'starting') {
        operation = failOperation(operation, 'DELIVERY_UNKNOWN');
        return { ok: true, operation };
      }
      operation = failOperation(operation, currentIdentity.policyDigest === request.policyDigest ? 'LAUNCH_IDENTITY_CHANGED' : 'POLICY_CHANGED');
      return { ok: true, operation };
    }
    const admission = deps.admissionStore.get(operation.dispatchId);
    if (!admission || admission.state === 'released' || !admission.sourceOpenId) {
      operation = failOperation(operation, 'UNAUTHORIZED_SOURCE');
      return { ok: true, operation };
    }
    if (!admissionSourceProofCompatible(operation, admission)) {
      operation = failOperation(operation, 'UNAUTHORIZED_SOURCE');
      return { ok: true, operation };
    }
    if (operation.kickoff.payload.topicStart) {
      const checked = await deps.resolveTopicStart?.(operation, admission.sourceOpenId);
      if (!checked?.ok || checked.workingDir !== admission.workingDir) {
        const refusal = checked && !checked.ok ? checked : fail('WORKDIR_REQUIRED', 'target directory changed');
        failOperation(operation, refusal.errorCode);
        return refusal;
      }
    } else if (operation.kickoff.payload.workingDir) {
      const checked = await deps.resolveRequestedWorkingDir?.(
        operation,
        admission.sourceOpenId,
        admission.chatType ?? 'group',
      );
      if (!checked?.ok || checked.workingDir !== admission.workingDir) {
        const refusal = checked && !checked.ok ? checked : fail('WORKDIR_REQUIRED', 'target directory changed');
        failOperation(operation, refusal.errorCode);
        return refusal;
      }
    }
    const inspected = operation.state === 'starting' ? deps.inspectLaunchSession?.(operation) : undefined;
    const excludeSessionId = ('targetSessionId' in operation && operation.targetSessionId)
      ? operation.targetSessionId
      : (inspected && (inspected.kind === 'unstarted' || inspected.kind === 'started' || inspected.kind === 'uncertain') ? inspected.sessionId : undefined);
    if (operation.directProtocol) {
      if (!deps.capacityAvailable({ reservedSlots: 0, excludeSessionId })) {
        return failCapacityUnavailable(operation);
      }
      if (await deps.resolveChatType(operation.chatId) !== admission.chatType) {
        return { ok: true, operation: failOperation(operation, 'TARGET_CHAT_UNSUPPORTED') };
      }
      let sourceOpenId: string;
      try { sourceOpenId = await deps.resolveSourceOpenId(operation.chatId, operation.sourceLarkAppId); }
      catch { return { ok: true, operation: failOperation(operation, 'TARGET_NOT_IN_CHAT') }; }
      if (sourceOpenId !== admission.sourceOpenId) return { ok: true, operation: failOperation(operation, 'UNAUTHORIZED_SOURCE') };
      if (admission.state === 'authorized') {
        const talk = deps.authorizeTalk(operation.chatId, sourceOpenId, operation.sourceLarkAppId, true);
        if (!talk.allowed || talk.quotaKey !== admission.quotaKey || talk.grantChatId !== admission.grantChatId) {
          return { ok: true, operation: failOperation(operation, 'UNAUTHORIZED_SOURCE') };
        }
      }
      if (!operation.kickoff.payload.workingDir && await deps.resolveWorkingDir(operation.chatId) !== admission.workingDir) {
        return { ok: true, operation: failOperation(operation, 'WORKDIR_REQUIRED') };
      }
      if (phase === 'reserve-root') {
        // A lost provider response can only be retried while its UUID is still retained.
        if (deps.now().getTime() - Date.parse(operation.updatedAt) >= DISPATCH_LAUNCH_PROVIDER_IDEMPOTENCY_MS) {
          return { ok: true, operation: failOperation(operation, 'DELIVERY_UNKNOWN') };
        }
        const rootMessageId = await deps.ensureRoot({ operation, providerUuid: stableId('dl', operation.dispatchId) });
        return { ok: true, operation: deps.operationStore.transition({
          dispatchId: operation.dispatchId, expectedState: 'prepared',
          next: { ...operation, directProtocol: 'v1', state: 'root_reserved', rootMessageId, updatedAt: deps.now().toISOString() },
        }) };
      }
      if (!('rootMessageId' in operation) || !operation.rootMessageId
          || !deps.verifyDirectBinding?.(operation, operation.rootMessageId)) {
        return { ok: true, operation: failOperation(operation, 'OPERATION_CONFLICT') };
      }
    }
    activeStartReservations.add(operation.dispatchId);
    try {
      const launchCapacityOk = deps.ensureLaunchCapacity
        ? await deps.ensureLaunchCapacity({ excludeSessionId })
        : deps.capacityAvailable({ reservedSlots: 0, excludeSessionId });
      if (!launchCapacityOk) {
        return await failCapacityUnavailable(operation);
      }
      if (operation.state !== 'starting') {
        operation = deps.operationStore.transition({
          dispatchId: operation.dispatchId, expectedState: operation.state,
          next: { ...operation, state: 'starting', updatedAt: deps.now().toISOString() },
        });
      }
      let starting = operation as StartingOperation;
      if (admission.state === 'authorized') {
        if (admission.quotaKey) {
          const quota = await deps.consumeQuotaOnce({
            receiptId: admission.quotaReceiptId, quotaKey: admission.quotaKey,
            // A same-chat grant omits grantChatId; only inherited grants name
            // their originating chat. The quota transaction needs the actual anchor.
            grantChatId: starting.directProtocol && admission.talkReason === 'chatGrant'
              ? admission.grantChatId ?? starting.chatId : admission.grantChatId,
            sourceOpenId: admission.sourceOpenId,
          });
          if (!quota.allow) {
            deps.admissionStore.release(starting.dispatchId, deps.now().toISOString());
            operation = failOperation(starting, 'UNAUTHORIZED_SOURCE');
            return { ok: true, operation };
          }
        }
        deps.admissionStore.commit(starting.dispatchId, deps.now().toISOString());
      }

      if (!starting.rootMessageId) {
        if (deps.now().getTime() - Date.parse(starting.updatedAt) >= DISPATCH_LAUNCH_PROVIDER_IDEMPOTENCY_MS) {
          operation = failOperation(starting, 'DELIVERY_UNKNOWN');
          return { ok: true, operation };
        }
        const rootMessageId = starting.kickoff.payload.topicStart?.rootMessageId ?? await deps.ensureRoot({ operation: starting, providerUuid: stableId('dl', starting.dispatchId) });
        starting = deps.operationStore.transition({
          dispatchId: starting.dispatchId, expectedState: 'starting',
          next: { ...starting, rootMessageId, updatedAt: deps.now().toISOString() },
        }) as StartingOperation;
      }
      const rootMessageId = starting.rootMessageId!;
      if (!starting.targetSessionId) {
        const session = await deps.ensureSession({ operation: starting, rootMessageId, sourceOpenId: admission.sourceOpenId });
        starting = deps.operationStore.transition({
          dispatchId: starting.dispatchId, expectedState: 'starting',
          next: { ...starting, targetSessionId: session.sessionId, updatedAt: deps.now().toISOString() },
        }) as StartingOperation;
      }
      if (!starting.kickoffTurnId || !starting.workerGeneration) {
        // The provider may have accepted the first turn just before the daemon
        // stopped. Once attempted, a topic kickoff must never be injected again.
        if (starting.directProtocol || starting.kickoff.payload.topicStart) {
          if (starting.kickoffTurnId) {
            operation = failOperation(starting, 'DELIVERY_UNKNOWN');
            return { ok: true, operation };
          }
          starting = deps.operationStore.transition({
            dispatchId: starting.dispatchId, expectedState: 'starting',
            next: { ...starting, kickoffTurnId: starting.directProtocol ? rootMessageId : starting.sourceTurnId, updatedAt: deps.now().toISOString() },
          }) as StartingOperation;
        }
        let worker: Awaited<ReturnType<typeof deps.ensureWorker>>;
        try {
          worker = await deps.ensureWorker({
            operation: starting, rootMessageId, sessionId: starting.targetSessionId!, sourceOpenId: admission.sourceOpenId,
          });
        } catch (error) {
          if (error instanceof DispatchLaunchCapacityUnavailableError) {
            return await failCapacityUnavailable(starting);
          }
          if (!starting.directProtocol) throw error;
          return { ok: true, operation: settleWorkerAttempt(starting) };
        }
        starting = deps.operationStore.transition({
          dispatchId: starting.dispatchId, expectedState: 'starting',
          next: { ...starting, kickoffTurnId: worker.kickoffTurnId, workerGeneration: worker.workerGeneration, updatedAt: deps.now().toISOString() },
        }) as StartingOperation;
      }
      operation = deps.operationStore.transition({
        dispatchId: starting.dispatchId, expectedState: 'starting',
        next: { ...starting, state: 'awaiting_proof', updatedAt: deps.now().toISOString() } as DispatchLaunchOperationV1,
      });
      return { ok: true, operation };
    } finally {
      activeStartReservations.delete(operation.dispatchId);
    }
  };

  const start = (request: DispatchLaunchStartRequestV1) => advance(request, 'start');
  const reserveRoot = (request: DispatchLaunchStartRequestV1) => advance(request, 'reserve-root');

  const cancel = async (dispatchId: string): Promise<DispatchLaunchTargetResult> => {
    const operation = deps.operationStore.get(dispatchId);
    if (!operation) return fail('OPERATION_NOT_FOUND', 'operation does not exist');
    if (terminal(operation)) {
      // A previous cancellation may have become durable before its parent
      // settlement failed. Replaying cancel must finish that parent write.
      if (operation.directProtocol) await deps.settleDirectFailure?.(operation);
      return { ok: true, operation };
    }
    if (operation.state === 'awaiting_proof') {
      if (deps.cancelSession) await deps.cancelSession(dispatchId, operation.targetSessionId);
      const cancelled = deps.operationStore.transition({
        dispatchId, expectedState: 'awaiting_proof',
        next: { ...operation, state: 'cancelled', errorCode: 'CANCELLED', updatedAt: deps.now().toISOString() },
      });
      if (cancelled.directProtocol) await deps.settleDirectFailure?.(cancelled);
      return { ok: true, operation: cancelled };
    }
    const admission = deps.admissionStore.get(dispatchId);
    if (admission?.state === 'authorized') deps.admissionStore.release(dispatchId, deps.now().toISOString());
    if (operation.state === 'starting' && deps.cancelSession) {
      await deps.cancelSession(dispatchId, operation.targetSessionId);
    }
    const cancelled = deps.operationStore.transition({
      dispatchId, expectedState: operation.state,
      next: { ...stripStartingMarkers(operation), state: 'cancelled', errorCode: 'CANCELLED', updatedAt: deps.now().toISOString() } as DispatchLaunchOperationV1,
    });
    if (cancelled.directProtocol) await deps.settleDirectFailure?.(cancelled);
    return { ok: true, operation: cancelled };
  };

  const recover = async (): Promise<void> => {
    for (const conflict of deps.operationStore.listRecoveryConflicts()) {
      deps.onRecoveryError?.(conflict.dispatchId, conflict.error);
    }
    for (const operation of deps.operationStore.listRecoverable()) {
      try {
        if (operation.directProtocol && terminal(operation)) {
          // The operation CAS may have committed just before a crash, leaving the
          // registry/project write untouched. Terminal rows therefore retain one
          // idempotent recovery obligation even though they never start again.
          await deps.settleDirectFailure?.(operation);
          continue;
        }
        if (operation.directProtocol) {
          // Neither side can have started the direct worker from a pre-start source
          // checkpoint. The source may have crashed between the two registry writes.
          const source = operation.owner === 'source';
          if (source || operation.state === 'prepared' || operation.state === 'root_reserved') {
            if (expired(operation, deps.now())) {
              // A source `starting` checkpoint may have sent start before the
              // crash. Never auto-fork it here, but do not leave it forever:
              // expiry is delivery-unknown unless the target later proves more.
              const errorCode = operation.state === 'starting' ? 'DELIVERY_UNKNOWN' as const : 'OPERATION_EXPIRED' as const;
              const next = { ...operation, state: errorCode === 'DELIVERY_UNKNOWN' ? 'delivery_unknown' as const : 'failed' as const,
                errorCode, updatedAt: deps.now().toISOString() } as DispatchLaunchOperationV1;
              // Parent projections first so a crash before the terminal CAS can replay this settlement.
              await deps.settleDirectFailure?.(next);
              if (source) deps.operationStore.transition({ dispatchId: operation.dispatchId, expectedState: operation.state, next });
              else failOperation(operation, errorCode);
            }
            continue;
          }
        }
        if (operation.state === 'created' || operation.state === 'preparing') {
          const result = await prepare({
            schemaVersion: 1,
            protocol: 'v1',
            ...(operation.directProtocol ? { directProtocol: operation.directProtocol } : {}),
            dispatchId: operation.dispatchId,
            source: {
              larkAppId: operation.sourceLarkAppId,
              sessionId: operation.sourceSessionId,
              turnId: operation.sourceTurnId,
              ...(operation.callerUnionId ? { callerUnionId: operation.callerUnionId } : {}),
            },
            targetLarkAppId: operation.targetLarkAppId,
            chatId: operation.chatId,
            kickoff: operation.kickoff,
            requestedOverride: operation.requestedOverride,
            expiresAt: operation.expiresAt,
          });
          if (!result.ok) deps.onRecoveryError?.(operation.dispatchId, result);
        } else if (operation.state === 'prepared' || operation.state === 'starting') {
          const result = await start({
            schemaVersion: 1,
            protocol: 'v1',
            dispatchId: operation.dispatchId,
            kickoffDigest: operation.kickoff.digest,
            policyDigest: operation.launchIdentity.policyDigest,
            launchIdentityDigest: dispatchLaunchIdentityDigest(operation.launchIdentity),
          });
          if (!result.ok) deps.onRecoveryError?.(operation.dispatchId, result);
          else if (operation.directProtocol && terminal(result.operation)) await deps.settleDirectFailure?.(result.operation);
        }
      } catch (error) {
        deps.onRecoveryError?.(operation.dispatchId, error);
      }
    }

    for (const operation of deps.operationStore.listAwaitingProof()) {
      try {
        if (operation.directProtocol && operation.owner === 'source') continue;
        if (deps.isLaunchSessionActive?.(operation) === false && expired(operation, deps.now())) {
          if (operation.directProtocol) {
            const next = { ...operation, state: 'delivery_unknown' as const, errorCode: 'DELIVERY_UNKNOWN' as const,
              updatedAt: deps.now().toISOString() };
            // Settle the parent before the terminal CAS; otherwise a crash in
            // between removes this row from every future recovery scan.
            await deps.settleDirectFailure?.(next);
          }
          failOperation(operation, 'DELIVERY_UNKNOWN');
        }
      } catch (error) {
        deps.onRecoveryError?.(operation.dispatchId, error);
      }
    }

    for (const receipt of deps.admissionStore.listAuthorized()) {
      try {
        const operation = deps.operationStore.get(receipt.dispatchId);
        const staleLaunched = operation?.state === 'awaiting_proof'
          && expired(operation, deps.now())
          && deps.isLaunchSessionActive?.(operation) === false;
        if (!operation
            || terminal(operation)
            || (operation.state !== 'awaiting_proof' && expired(operation, deps.now()))
            || staleLaunched) {
          deps.admissionStore.release(receipt.dispatchId, deps.now().toISOString());
        }
      } catch (error) {
        deps.onRecoveryError?.(receipt.dispatchId, error);
      }
    }
  };

  return { prepare, reserveRoot, start, cancel, recover, query: (dispatchId: string) => deps.operationStore.get(dispatchId) };
}

export type DispatchLaunchTargetCoordinator = ReturnType<typeof createDispatchLaunchTargetCoordinator>;
