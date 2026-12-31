import { randomUUID } from 'node:crypto';
import type { CliTurnPayload, TrustedCaller } from '../types.js';
import { remoteRetirementAdmissionPhase, type DaemonSession } from './types.js';
import * as sessionStore from '../services/session-store.js';
import { getBot } from '../bot-registry.js';
import { logger } from '../utils/logger.js';
import { withBotTurnMutation, tryWithBotTurnMutation } from './bot-turn-mutation-gate.js';
import { failedTurnCaller } from './failed-turn-recovery.js';
import { pickTurnReplyTarget } from './reply-target.js';
import { rememberLastCliInput } from './session-manager.js';
import { armSilentScheduledTurn, isSilentScheduledTurn } from './silent-schedule-turns.js';
import { parseScheduledTurnId } from './scheduled-turn-provenance.js';
import {
  findActiveBySessionId,
  isSessionTransferring,
  externalAuthorizationScheduledTurnCaller,
  prepareFailedTurnRecoveryIdentity,
  sendWorkerInput,
} from './worker-pool.js';

/** Provider-neutral instruction for a Remote Runner that retained the blocked
 * turn's native context. No account, link, credential, or scope is included. */
export function externalAuthorizationContinuationPrompt(turnIds: readonly string[]): string {
  return [
    '[BOTMUX_EXTERNAL_AUTHORIZATION_COMPLETED] The requesting actor completed authorization.',
    'Continue only that actor\'s interrupted turns listed below; do not redo work already completed:',
    ...turnIds,
    'Do not ask the actor to confirm authorization again.',
  ].join('\n');
}

export interface ExternalAuthorizationCompletion {
  turnId: string;
  wait: { openId: string; turnIds: readonly string[] };
}

export type ExternalAuthorizationContinuationOutcome =
  | 'session_not_active' | 'not_remote_runner' | 'worker_not_ready'
  | 'transferring' | 'turn_in_progress' | 'no_human_caller'
  | 'caller_mismatch' | 'caller_not_allowed'
  | 'session_changed' | 'wait_superseded' | 'wait_expired'
  | 'retry_unsubmitted' | 'dispatch_unknown' | 'submitted';

export interface ExternalAuthorizationContinuationDecision {
  kind: 'continue' | 'skip';
  caller?: TrustedCaller;
  prompt?: string;
  reason?: ExternalAuthorizationContinuationOutcome;
}

export interface ExternalAuthorizationContinuationDeps {
  callerOf(ds: DaemonSession, turnId: string): TrustedCaller | undefined;
  mayTalk(ds: DaemonSession, caller: TrustedCaller): boolean;
  transferring(ds: DaemonSession): boolean;
  /** Backends whose CLI keeps the blocked turn's context. Defaults to Remote Runner. */
  supportsBackend?(ds: DaemonSession): boolean;
  prompt?(turnIds: readonly string[]): string;
  /** Host-only internal task continuation; never supplied by message/tool input. */
  validateInternalCaller?(ds: DaemonSession, caller: TrustedCaller, turnId: string): boolean;
  continuationTurnId?(admittedTurnId: string): string;
  prepareIdentity?(ds: DaemonSession, turnId: string): Promise<void>;
  /** Optional bounded acquisition for callers whose preparation runs outside
   * the mutation gate. Unset preserves the legacy unbounded continuation. */
  mutationAcquireTimeoutMs?: number;
  /** Full lifecycle validity for work prepared outside the mutation gate. */
  lifecycleValid?(ds: DaemonSession): boolean;
  /** In a chat-scope session, a source turn without a topic root keeps none, so
   * the answer goes to that message instead of the session's first one. */
  keepRootlessChatTurn?: boolean;
}

function defaultExternalAuthorizationCaller(ds: DaemonSession, turnId: string): TrustedCaller | undefined {
  const admittedTurnId = externalContinuationAdmittedTurnId(ds, turnId) ?? turnId;
  // A syntactically scheduled turn never falls back to failed/reply metadata:
  // task deletion or loss of run-as identity must revoke a pending continuation.
  if (parseScheduledTurnId(admittedTurnId)) return externalAuthorizationScheduledTurnCaller(ds, admittedTurnId);
  return failedTurnCaller(ds, turnId, { includeRecordedCaller: true });
}

export function matchingExternalAuthorizationTurns(
  ds: DaemonSession,
  wait: ExternalAuthorizationCompletion['wait'],
  callerOf: ExternalAuthorizationContinuationDeps['callerOf'] = defaultExternalAuthorizationCaller,
): string[] {
  return wait.turnIds.filter(turnId => {
    const caller = callerOf(ds, turnId);
    return caller?.senderType === 'user' && caller.requestLarkAppId === ds.larkAppId
      && caller.requestUserOpenId === wait.openId;
  });
}

function resolveExternalAuthorizationCaller(
  ds: DaemonSession,
  completion: ExternalAuthorizationCompletion,
  deps: ExternalAuthorizationContinuationDeps,
): ExternalAuthorizationContinuationDecision {
  const skip = (reason: ExternalAuthorizationContinuationOutcome): ExternalAuthorizationContinuationDecision => ({ kind: 'skip', reason });
  const caller = deps.callerOf(ds, completion.turnId);
  const internal = !!caller && deps.validateInternalCaller?.(ds, caller, completion.turnId) === true;
  if (!caller || !internal && (caller.senderType !== 'user' || !caller.requestUserOpenId)) return skip('no_human_caller');
  if ((!internal && caller.requestUserOpenId !== completion.wait.openId)
    || !completion.wait.turnIds.includes(completion.turnId)
    || completion.wait.turnIds.some(id => {
      const c = deps.callerOf(ds,id);
      return !c || !(deps.validateInternalCaller?.(ds,c,id) || c.senderType === 'user'
        && c.requestUserOpenId === completion.wait.openId && c.requestLarkAppId === ds.larkAppId);
    })) {
    return skip('caller_mismatch');
  }
  if (!deps.mayTalk(ds, caller)) return skip('caller_not_allowed');
  return {
    kind: 'continue',
    caller,
    prompt: (deps.prompt ?? externalAuthorizationContinuationPrompt)(completion.wait.turnIds),
  };
}

function isRemoteRunner(ds: DaemonSession): boolean {
  return (ds.initConfig?.backendType ?? ds.session.backendType) === 'remote-runner';
}

export function decideExternalAuthorizationContinuation(
  ds: DaemonSession,
  completion: ExternalAuthorizationCompletion,
  deps: ExternalAuthorizationContinuationDeps,
): ExternalAuthorizationContinuationDecision {
  const skip = (reason: ExternalAuthorizationContinuationOutcome): ExternalAuthorizationContinuationDecision => ({ kind: 'skip', reason });
  if (ds.session.status !== 'active') return skip('session_not_active');
  if (!(deps.supportsBackend ?? isRemoteRunner)(ds)) return skip('not_remote_runner');
  if (!ds.worker || ds.worker.killed || ds.worker.connected === false || ds.workerReady === false) return skip('worker_not_ready');
  if (deps.transferring(ds) || remoteRetirementAdmissionPhase(ds)) return skip('transferring');
  if (ds.activeInteractiveTurn || ds.preparingInteractiveTurn) return skip('turn_in_progress');
  return resolveExternalAuthorizationCaller(ds, completion, deps);
}

export const externalAuthorizationContinuationDeps: ExternalAuthorizationContinuationDeps = {
  callerOf: defaultExternalAuthorizationCaller,
  // This continuation was already admitted as the original actor. A group
  // mention requirement must not swallow it; an explicit block still does.
  mayTalk: (ds, caller) => {
    const bot = getBot(ds.larkAppId);
    const openId = caller.requestUserOpenId!;
    // Administrators keep the existing precedence over the deny list.
    return bot.resolvedAllowedUsers.includes(openId) || !bot.resolvedBlockedUsers.includes(openId);
  },
  transferring: ds => isSessionTransferring(ds),
  lifecycleValid: ds => findActiveBySessionId(ds.session.sessionId) === ds
    && ds.session.status === 'active' && !isSessionTransferring(ds) && remoteRetirementAdmissionPhase(ds) === null,
  prepareIdentity: (ds, turnId) => prepareFailedTurnRecoveryIdentity(ds, turnId),
};

const CONTINUATION_TURN_RE = /^bmx-authorized-[0-9a-f-]{36}:(.+)$/;
const TURN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;

export function externalAuthorizationContinuationTurnId(admittedTurnId: string): string {
  const turnId = `bmx-authorized-${randomUUID()}:${admittedTurnId}`;
  return TURN_ID_RE.test(turnId) ? turnId : `bmx-authorized-${randomUUID()}`;
}

export function externalContinuationAdmittedTurnId(
  ds: Pick<DaemonSession, 'authorizationContinuation'>,
  turnId: string,
): string | undefined {
  if (ds.authorizationContinuation?.turnId === turnId) return ds.authorizationContinuation.admittedTurnId;
  return CONTINUATION_TURN_RE.exec(turnId)?.[1];
}

export function inheritExternalAuthorizationReplyContext(
  session: Pick<DaemonSession['session'], 'turnReplyContexts'>,
  blockedTurnId: string,
  continuationTurnId: string,
): boolean {
  const blocked = session.turnReplyContexts?.[blockedTurnId];
  if (!blocked || session.turnReplyContexts?.[continuationTurnId]) return false;
  session.turnReplyContexts = {
    ...session.turnReplyContexts,
    [continuationTurnId]: { ...blocked, target: { ...blocked.target } },
  };
  return true;
}

export interface ExternalAuthorizationContinuationDispatch {
  fence(): 'session_changed' | 'transferring' | 'wait_superseded' | 'wait_expired' | undefined;
  reserve(turnId: string): Promise<boolean>;
  onDispatch(outcome: 'submitted' | 'dispatch_unknown'): void;
}

/** Preparation is durable before the reservation CAS. Only then may Worker IPC
 * be attempted. A throw after that boundary is uncertainty, never a safe retry. */
export async function continueAfterExternalAuthorization(
  ds: DaemonSession,
  completion: ExternalAuthorizationCompletion,
  deps: ExternalAuthorizationContinuationDeps = externalAuthorizationContinuationDeps,
  dispatch?: ExternalAuthorizationContinuationDispatch,
): Promise<ExternalAuthorizationContinuationOutcome> {
  const initialFence = dispatch?.fence();
  if (initialFence) return initialFence;
  const initial = decideExternalAuthorizationContinuation(ds, completion, deps);
  if (initial.kind === 'skip') return initial.reason!;
  const run = async (): Promise<ExternalAuthorizationContinuationOutcome> => {
    if (findActiveBySessionId(ds.session.sessionId) !== ds) return 'session_changed';
    const gateFence = dispatch?.fence();
    if (gateFence) return gateFence;
    const decision = decideExternalAuthorizationContinuation(ds, completion, deps);
    if (decision.kind === 'skip') return decision.reason!;
    const { caller, prompt } = decision;
    const admittedTurnId = externalContinuationAdmittedTurnId(ds, completion.turnId) ?? completion.turnId;
    const turnId = deps.continuationTurnId?.(admittedTurnId) ?? externalAuthorizationContinuationTurnId(admittedTurnId);
    if (!TURN_ID_RE.test(turnId) || turnId === completion.turnId) return 'wait_superseded';
    const now = new Date().toISOString();
    const prior = {
      replyTargets: ds.session.replyTargets,
      turnReplyContexts: ds.session.turnReplyContexts,
      activeInteractiveTurn: ds.activeInteractiveTurn,
      currentReplyTarget: ds.currentReplyTarget,
      sessionCurrentReplyTarget: ds.session.currentReplyTarget,
      continuation: ds.authorizationContinuation,
      deferredScheduleRun: ds.session.deferredScheduleRun ? { ...ds.session.deferredScheduleRun } : undefined,
      docCommentTargets: ds.session.docCommentTargets ? { ...ds.session.docCommentTargets } : undefined,
      hadDocCommentTurn: ds.docCommentTurns?.has(turnId) ?? false,
      hadSilentTurn: ds.silentScheduledTurns?.has(turnId) ?? false,
    };
    const rollback = (): void => {
      ds.authorizationContinuation = prior.continuation;
      ds.session.replyTargets = prior.replyTargets;
      ds.session.turnReplyContexts = prior.turnReplyContexts;
      if (ds.activeInteractiveTurn?.turnId === turnId) ds.activeInteractiveTurn = prior.activeInteractiveTurn;
      ds.currentReplyTarget = prior.currentReplyTarget;
      ds.session.currentReplyTarget = prior.sessionCurrentReplyTarget;
      ds.session.deferredScheduleRun = prior.deferredScheduleRun;
      ds.session.docCommentTargets = prior.docCommentTargets;
      if (!prior.hadDocCommentTurn) ds.docCommentTurns?.delete(turnId);
      if (!prior.hadSilentTurn) ds.silentScheduledTurns?.delete(turnId);
      try { sessionStore.updateSession(ds.session); } catch { /* next session write retries */ }
    };

    const priorDocMemory = ds.docCommentTurns?.get(completion.turnId) ?? ds.docCommentTurns?.get(admittedTurnId);
    const priorDocPersisted = ds.session.docCommentTargets?.[completion.turnId]
      ?? ds.session.docCommentTargets?.[admittedTurnId];
    if (priorDocMemory || priorDocPersisted) {
      const memory = priorDocMemory ?? { ...priorDocPersisted! };
      (ds.docCommentTurns ??= new Map()).set(turnId, { ...memory });
      ds.session.docCommentTargets = {
        ...ds.session.docCommentTargets,
        [turnId]: { ...(priorDocPersisted ?? memory), turnId },
      };
    }
    if (ds.session.deferredScheduleRun) {
      ds.session.deferredScheduleRun = { ...ds.session.deferredScheduleRun, turnId };
      armSilentScheduledTurn(ds, turnId);
    } else if (isSilentScheduledTurn(ds, completion.turnId) || isSilentScheduledTurn(ds, admittedTurnId)) {
      armSilentScheduledTurn(ds, turnId);
    }

    const priorReply = pickTurnReplyTarget(ds.session, completion.turnId)
      ?? pickTurnReplyTarget(ds.session, admittedTurnId);
    const rootMessageId = priorReply?.rootMessageId
      ?? (deps.keepRootlessChatTurn && ds.scope === 'chat' ? undefined : ds.session.rootMessageId);
    ds.session.replyTargets = {
      ...ds.session.replyTargets,
      [turnId]: {
        ...priorReply,
        ...(rootMessageId ? { rootMessageId } : {}),
        senderOpenId: caller!.requestUserOpenId,
        participants: priorReply?.participants ?? (caller!.requestUserOpenId ? [{ openId: caller!.requestUserOpenId, isBot: caller!.senderType !== 'user' }] : []),
        updatedAt: now,
      },
    };
    if (!inheritExternalAuthorizationReplyContext(ds.session, completion.turnId, turnId)) {
      inheritExternalAuthorizationReplyContext(ds.session, admittedTurnId, turnId);
    }
    ds.activeInteractiveTurn = { turnId, caller: { ...caller! }, userPrompt: prompt! };
    ds.currentReplyTarget = ds.scope === 'chat' && rootMessageId ? { rootMessageId, turnId, updatedAt: now } : undefined;
    ds.session.currentReplyTarget = ds.currentReplyTarget ? { ...ds.currentReplyTarget } : undefined;
    const preparedWorker = ds.worker;
    const checkBeforeSend = (): ExternalAuthorizationContinuationOutcome | undefined => {
      const fence = dispatch?.fence();
      if (fence) return fence;
      if (findActiveBySessionId(ds.session.sessionId) !== ds) return 'session_changed';
      if (ds.session.status !== 'active') return 'session_not_active';
      if (deps.transferring(ds) || remoteRetirementAdmissionPhase(ds)) return 'transferring';
      if (!ds.worker || ds.worker !== preparedWorker || ds.worker.killed || ds.worker.connected === false
        || ds.workerReady === false || ds.activeInteractiveTurn?.turnId !== turnId) return 'retry_unsubmitted';
      // Preparation and reservation are asynchronous admission boundaries.
      // Re-read caller authority and the live allow/block decision at each one.
      const currentCaller = resolveExternalAuthorizationCaller(ds, completion, deps);
      return currentCaller.kind === 'skip' ? currentCaller.reason! : undefined;
    };
    try {
      sessionStore.updateSession(ds.session);
      await (deps.prepareIdentity ?? prepareFailedTurnRecoveryIdentity)(ds, turnId);
      const beforeReserve = checkBeforeSend();
      if (beforeReserve) { rollback(); return beforeReserve; }
      if (dispatch && !await dispatch.reserve(turnId)) { rollback(); return 'wait_superseded'; }
    } catch (error) {
      rollback();
      logger.warn(`[external-authorization] continuation preparation failed: ${error instanceof Error ? error.message : String(error)}`);
      return 'retry_unsubmitted';
    }
    const beforeSend = checkBeforeSend();
    if (beforeSend) { rollback(); return beforeSend; }
    ds.authorizationContinuation = { turnId, admittedTurnId };
    const payload: CliTurnPayload = { content: prompt! };
    try {
      if (!sendWorkerInput(ds, payload, turnId, {
        trustedCaller: { ...caller! }, atMostOnce: true, notifyRejection: false,
        throwOnSendError: true,
      })) {
        rollback();
        return 'retry_unsubmitted';
      }
    } catch (error) {
      dispatch?.onDispatch('dispatch_unknown');
      logger.warn(`[external-authorization] continuation submission is uncertain: ${error instanceof Error ? error.message : String(error)}`);
      return 'dispatch_unknown';
    }
    dispatch?.onDispatch('submitted');
    try {
      rememberLastCliInput(ds, prompt!, payload, turnId);
      sessionStore.updateSession(ds.session);
    } catch { /* accepted already; later session writes retain it */ }
    return 'submitted';
  };
  if (deps.mutationAcquireTimeoutMs === undefined) return withBotTurnMutation(ds.larkAppId, run);
  const acquired = await tryWithBotTurnMutation(ds.larkAppId, deps.mutationAcquireTimeoutMs, run);
  return acquired.acquired ? acquired.value : 'wait_expired';
}
