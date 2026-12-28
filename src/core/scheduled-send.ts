import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import type { Session } from '../types.js';
import { config } from '../config.js';
import { recordScheduleResultRoute, readScheduleResultRoute } from '../services/schedule-result-route-store.js';
import { scheduleResultTargetKeyPrefix } from './schedule-result-ledger-key.js';
import { normalizeScheduleResultDelivery, type ScheduleResultTarget } from './schedule-result-targets.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { FileLockTimeoutError, withFileLockSync } from '../utils/file-lock.js';
import { TurnSendLedger, type TurnSendLedgerKey, type TurnSendLedgerRecord } from '../services/turn-send-ledger.js';
import { ProtectedResultStore } from '../services/protected-result-store.js';
import { isManualScheduledTurn, parseScheduledTurnId, scheduledAuthorityAdmissionKey } from './scheduled-turn-provenance.js';
import type { ScheduleAuthorityRecord } from '../services/schedule-authority-store.js';

type ScheduleSession = Pick<Session, 'sessionId' | 'larkAppId' | 'chatId' | 'projectRouteRevision' | 'scheduledRun' | 'scheduledRuns' | 'scheduledRunOutstanding' | 'ordinaryTurnRecovery'>;

export type ScheduledRunTriggerEvidence = (taskId: string, runId: string) => 'scheduler' | 'dashboard' | 'message' | undefined;

export function scheduledSessionRun(session: ScheduleSession | undefined, turnId: string | undefined): Session['scheduledRun'] {
  if (!session || !turnId) return;
  const run = session.scheduledRuns?.[turnId]
    ?? (session.scheduledRun?.turnId === turnId ? session.scheduledRun : undefined);
  const recovery = session.ordinaryTurnRecovery;
  // Pre-provenance archives did not mark continuations on their run row. The
  // current host recovery state supplies the same proof for a live legacy turn.
  if (run && !run.recoveryOfTurnId && recovery?.currentTurnId === turnId
    && recovery.logicalTurnId !== turnId && parseScheduledTurnId(recovery.logicalTurnId) === run.taskId) {
    return { ...run, recoveryOfTurnId: recovery.logicalTurnId };
  }
  return run;
}

export function scheduledSessionRunWithEvidence(
  session: ScheduleSession | undefined,
  turnId: string | undefined,
  loadTrigger: ScheduledRunTriggerEvidence,
): Session['scheduledRun'] {
  const run = scheduledSessionRun(session, turnId);
  if (!run || run.trigger) return run;
  const trigger = loadTrigger(run.taskId, run.runId);
  return trigger ? { ...run, trigger } : run;
}

function pruneScheduledSessionRuns(session: Session): void {
  const outstanding = session.scheduledRunOutstanding ?? {};
  const entries = Object.entries(session.scheduledRuns ?? {});
  const settled = entries.filter(([turnId]) => !outstanding[turnId]).slice(-100);
  const keep = new Set([...Object.keys(outstanding), ...settled.map(([turnId]) => turnId)]);
  session.scheduledRuns = Object.fromEntries(entries.filter(([turnId]) => keep.has(turnId)));
}

export function recordScheduledSessionRun(session: Session, run: NonNullable<Session['scheduledRun']>): void {
  if (run.resultDelivery || session.scheduledResultRouting) {
    if (!session.larkAppId || parseScheduledTurnId(run.turnId) !== run.taskId) throw new Error('schedule_result_identity_missing');
    recordScheduleResultRoute(config.session.dataDir, { sessionId: session.sessionId,
      larkAppId: session.larkAppId, turnId: run.turnId }, run.resultDelivery ?? null);
    if (run.resultDelivery && !session.scheduledResultRouting) {
      // Existing ordinary runs keep their original reply route after their
      // bounded metadata is evicted, rather than inheriting a private-run fence.
      const previous = { ...session.scheduledRuns };
      if (session.scheduledRun) previous[session.scheduledRun.turnId] = session.scheduledRun;
      for (const prior of Object.values(previous)) {
        if (!prior.resultDelivery && parseScheduledTurnId(prior.turnId) === prior.taskId) {
          recordScheduleResultRoute(config.session.dataDir, { sessionId: session.sessionId,
            larkAppId: session.larkAppId, turnId: prior.turnId }, null);
        }
      }
      session.scheduledResultRouting = true;
    }
  }
  // Upgrade migration: retain the previous bounded cache as legacy outstanding
  // work so an old unwritten dashboard turn cannot be evicted by new ticks. It is
  // still bounded by the old 100-entry limit; new growth is limited to unsettled turns.
  if (!session.scheduledRunOutstanding) {
    const legacyRuns = { ...session.scheduledRuns };
    if (session.scheduledRun && !legacyRuns[session.scheduledRun.turnId]) {
      legacyRuns[session.scheduledRun.turnId] = session.scheduledRun;
    }
    session.scheduledRuns = legacyRuns;
    session.scheduledRunOutstanding = Object.fromEntries(Object.keys(legacyRuns).map(turnId => [turnId, true as const]));
  }
  session.scheduledRun = run;
  session.scheduledRunOutstanding[run.turnId] = true;
  session.scheduledRuns = { ...session.scheduledRuns, [run.turnId]: run };
  pruneScheduledSessionRuns(session);
}

/** Move a terminal/rejected turn out of outstanding storage. Its binding remains
 * in the separately capped settled history for late output and audit readers. */
export function settleScheduledSessionRun(session: Session, turnId: string): boolean {
  if (!session.scheduledRunOutstanding?.[turnId]) return false;
  const settledRun = session.scheduledRuns?.[turnId]
    ?? (session.scheduledRun?.turnId === turnId ? session.scheduledRun : undefined);
  if (settledRun) {
    // Delivery failure reconciliation runs AFTER the terminal callback. Move the
    // just-settled binding to the newest settled end so the 100-entry history cap
    // evicts an older settled run, not the turn whose delivery is still being reconciled.
    session.scheduledRuns = Object.fromEntries([
      ...Object.entries(session.scheduledRuns ?? {}).filter(([id]) => id !== turnId),
      [turnId, settledRun],
    ]);
  }
  delete session.scheduledRunOutstanding[turnId];
  pruneScheduledSessionRuns(session);
  return true;
}

function assertOriginalScheduleAuthority(
  original: Session['scheduledRun'], authority: ScheduleAuthorityRecord | undefined,
): void {
  if (!authority || !original?.replayAuthorityKey || original.runId !== authority.task.lastRunId
    || original.replayAuthorityKey !== scheduledAuthorityAdmissionKey(authority)) {
    throw new Error('scheduled replay authority no longer matches original admission');
  }
}

export function assertScheduledReplayAuthority(
  session: Session, turnId: string, authority: ScheduleAuthorityRecord | undefined,
): void {
  const replay = session.failedTurnRecovery;
  if (!replay?.scheduleReplay || replay.turnId !== turnId) return;
  assertOriginalScheduleAuthority(scheduledSessionRun(session, replay.originalTurnId), authority);
}

export function assertScheduledReplayPrincipal(
  session: Session, turnId: string, actor: { openId: string; unionId?: string } | undefined,
): void {
  const replay = session.failedTurnRecovery;
  if (!actor || !replay?.scheduleReplay || replay.turnId !== turnId) return;
  const caller = replay.caller;
  if (caller.requestUserUnionId ? caller.requestUserUnionId !== actor.unionId
    : caller.requestUserOpenId !== actor.openId) {
    throw new Error('scheduled replay cannot acquire a different principal');
  }
}

/** Only the daemon's recovery coordinator may link its freshly minted turn to
 * the original run. A task prefix alone cannot extend a paused-run permit. */
export function prepareScheduledRecoveryRun(session: Session, turnId: string, deps: {
  getAuthority: (taskId: string) => ScheduleAuthorityRecord | undefined;
  admitManualTurn: (taskId: string, runId: string, turnId: string) => boolean;
  persist: () => void;
}): void {
  const recovery = session.ordinaryTurnRecovery;
  const native = session.failedTurnRecovery;
  const continuation = recovery?.currentTurnId === turnId && recovery.logicalTurnId !== turnId
    && ['dispatching', 'running'].includes(recovery.status) ? recovery.logicalTurnId : undefined;
  // Provider continuations of a host replay keep the original occurrence's
  // execution anchor, including private tasks with a per-occurrence virtual chat.
  const hostReplay = native?.scheduleReplay
    && (native.turnId === turnId || continuation === (native.recoveryLogicalTurnId ?? native.turnId))
    ? native : undefined;
  const originalTurnId = hostReplay?.originalTurnId ?? continuation;
  if (!originalTurnId || originalTurnId === turnId) return;
  const taskId = parseScheduledTurnId(turnId);
  if (!taskId || parseScheduledTurnId(originalTurnId) !== taskId) return;
  const original = scheduledSessionRun(session, originalTurnId);
  const authority = deps.getAuthority(taskId);
  if (hostReplay) assertOriginalScheduleAuthority(original, authority);
  if (!original || !authority || original.taskId !== taskId || authority.task.lastRunId !== original.runId
    || (authority.state !== 'active' && !(authority.state === 'completed'
      && authority.task.disabledReason === 'once_completed')
      && !(authority.state === 'paused' && isManualScheduledTurn(authority.task, originalTurnId)
        && deps.admitManualTurn(taskId, original.runId, turnId)))) {
    throw new Error('scheduled recovery no longer owns its original execution');
  }
  recordScheduledSessionRun(session, { ...original, turnId, recoveryOfTurnId: originalTurnId });
  deps.persist();
}

/** Caller must supply a marker/host-attested origin, never a model env hint. */
export function feedbackPolicyForScheduledSend<T extends { audience: string }>(input: {
  policy: T | undefined;
  requesterSubjectId?: string;
  authenticatedTurnId?: string;
  session: ScheduleSession | undefined;
}): T | undefined {
  const run = scheduledSessionRun(input.session, input.authenticatedTurnId);
  return input.policy?.audience === 'requester' && !input.requesterSubjectId
    && run && input.authenticatedTurnId === run.turnId
    && parseScheduledTurnId(run.turnId) === run.taskId
    ? undefined : input.policy;
}

interface SendFailure {
  taskId: string;
  runId?: string;
  turnId: string;
  unknown: boolean;
  error: string;
  /** Worker-side protected handoff evidence has an exact turn but no runId. */
  protectedHandoff?: true;
}

function failurePath(dataDir: string, session: ScheduleSession, turnId: string): string {
  return new TurnSendLedger(dataDir).scheduleFailurePath({
    larkAppId: session.larkAppId!, sessionId: session.sessionId, turnId,
  });
}

function readFailure(dataDir: string, session: ScheduleSession, turnId: string): SendFailure | undefined {
  const path = failurePath(dataDir, session, turnId);
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe scheduled send observation');
  const raw = JSON.parse(readFileSync(path, 'utf8')) as SendFailure;
  const run = scheduledSessionRun(session, turnId);
  if (raw.taskId !== run?.taskId || raw.turnId !== turnId
    || (raw.protectedHandoff === true ? raw.runId !== undefined || raw.unknown !== true : raw.runId !== run.runId)
    || (raw.protectedHandoff !== undefined && raw.protectedHandoff !== true)
    || typeof raw.unknown !== 'boolean' || typeof raw.error !== 'string') return;
  return raw;
}

/** Record a worker-side protected handoff with no acknowledged daemon receipt.
 * The worker knows the exact host-authenticated schedule turn but a live
 * continuation need not have that run's id in its init snapshot. The sidecar is
 * observability-only and deliberately carries neither business content nor a
 * retry grant; settlement resolves the current run from its own session row. */
export function recordScheduledProtectedHandoffUnknown(
  dataDir: string,
  session: Pick<Session, 'sessionId' | 'larkAppId'>,
  turnId: string,
): void {
  const taskId = parseScheduledTurnId(turnId);
  if (!taskId || !session.larkAppId) return;
  const ledger = new TurnSendLedger(dataDir);
  const path = ledger.scheduleFailurePath({ larkAppId: session.larkAppId, sessionId: session.sessionId, turnId });
  const directory = ledger.sessionDirectory(session.sessionId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const dir of [ledger.directory, directory]) {
    if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) {
      throw new Error('Unsafe scheduled send directory');
    }
  }
  withFileLockSync(path, () => {
    const failure: SendFailure = {
      taskId, turnId, unknown: true, protectedHandoff: true,
      error: 'protected result host handoff did not produce an acknowledged receipt',
    };
    atomicWriteFileSync(path, JSON.stringify(failure), { mode: 0o600, durable: true, followTargetSymlink: false });
  });
}

/** Current durable private-fanout evidence used to recompute stale sidecar
 * uncertainty. An unresolved provider call always has an in-flight per-target
 * publication; completed/rejected-only evidence must not keep an old timeout sticky. */
function privatePublicationProgress(
  dataDir: string,
  session: ScheduleSession,
  turnId: string,
): 'not_private' | 'in_flight' | 'settled' | 'unavailable' {
  try {
    const run = scheduledSessionRun(session, turnId);
    if (!run || !session.larkAppId) return 'not_private';
    let route = readScheduleResultRoute(dataDir, {
      larkAppId: session.larkAppId, sessionId: session.sessionId, turnId,
    });
    const frozen = normalizeScheduleResultDelivery(run.resultDelivery);
    if (frozen) {
      if (route !== undefined && JSON.stringify(route) !== JSON.stringify(frozen)) return 'unavailable';
      route = frozen;
    }
    if (!route) return 'not_private';
    const targets: ScheduleResultTarget[] = [
      ...route.users.map(id => ({ kind: 'user' as const, id })),
      ...route.chats.map(id => ({ kind: 'chat' as const, id })),
    ];
    if (!targets.length) return 'not_private';
    const receipts = new TurnSendLedger(dataDir).inspect({ larkAppId: session.larkAppId, sessionId: session.sessionId });
    return targets.some(target => {
      const prefix = `${scheduleResultTargetKeyPrefix(turnId, target, 'final')}:`;
      return receipts.some(record => record.turnId.startsWith(prefix)
        && (record.state === 'in_flight' || record.state === 'incomplete'));
    }) ? 'in_flight' : 'settled';
  } catch {
    return 'unavailable';
  }
}

/** Observability only. This sidecar never grants identity or authorizes retry. */
export class ScheduleSendAttempt {
  private providerStarted = false;
  constructor(private dataDir: string, private session: ScheduleSession, private turnId: string) {}
  providerRequestStarted(): void { this.providerStarted = true; }
  fail(error: unknown): void {
    const run = scheduledSessionRun(this.session, this.turnId);
    if (!run || !this.session.larkAppId || run.turnId !== this.turnId
      || parseScheduledTurnId(this.turnId) !== run.taskId) return;
    const path = failurePath(this.dataDir, this.session, this.turnId);
    const ledger = new TurnSendLedger(this.dataDir);
    const directory = ledger.sessionDirectory(this.session.sessionId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const dir of [ledger.directory, directory]) {
      if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) {
        throw new Error('Unsafe scheduled send directory');
      }
    }
    withFileLockSync(path, () => {
      const prior = readFailure(this.dataDir, this.session, this.turnId);
      const receipt = ledger.read({ larkAppId: this.session.larkAppId!, sessionId: this.session.sessionId, turnId: this.turnId });
      const privateProgress = privatePublicationProgress(this.dataDir, this.session, this.turnId);
      const carryPriorUnknown = prior?.unknown === true && (prior.protectedHandoff === true
        || privateProgress === 'not_private' || privateProgress === 'unavailable' || privateProgress === 'in_flight');
      const unknown = this.providerStarted || carryPriorUnknown || !!receipt?.publication
        || receipt?.nonIdempotentSequence?.inFlightStep !== undefined || privateProgress === 'in_flight';
      const failure: SendFailure = { ...run, unknown,
        error: (prior && prior.unknown === unknown ? prior.error
          : error instanceof Error ? error.message : String(error)).slice(0, 2048) };
      atomicWriteFileSync(path, JSON.stringify(failure), { mode: 0o600, durable: true, followTargetSymlink: false });
    });
  }
}

export type ScheduledSendSettlement =
  | { state: 'ignored' | 'silent' | 'in_flight' }
  | { state: 'delivered'; messageId: string; targetChatId?: string }
  | { state: 'failed'; taskId: string; runId: string; errorCode: 'schedule_send_rejected' | 'schedule_send_unknown'; error: string };

/** How long a send that is still being delivered may hold back its settlement
 * before it is accounted unknown. */
export const SCHEDULED_SEND_IN_FLIGHT_LIMIT_MS = 10 * 60_000;

export function scheduledSendInFlightRecheckMs(checks: number): number {
  return Math.min(15_000, 500 * 2 ** Math.min(checks, 5));
}

/**
 * A private result turn fans out to one durable ledger receipt per destination
 * under stable `schedule-result:<target>` keys. Only an actual-final receipt
 * counts: progress/auxiliary keys live in another logical dimension. Every
 * frozen target must confirm final before the turn is delivered. An unfinished
 * final publication is commit-unknown even though the real turn key carries no
 * ordinary receipt (the raw final_output path does not write one). Undefined
 * leaves rejection/silence classification to the caller's other evidence.
 */
function settlePrivateResultDelivery(
  dataDir: string,
  key: TurnSendLedgerKey,
  ledger: TurnSendLedger,
  frozenDelivery: NonNullable<Session['scheduledRun']>['resultDelivery'],
  unknown: (error: string) => ScheduledSendSettlement,
  treatPartialAsUnknown = false,
): ScheduledSendSettlement | undefined {
  let route: ReturnType<typeof readScheduleResultRoute>;
  try {
    route = readScheduleResultRoute(dataDir, key);
    const frozen = normalizeScheduleResultDelivery(frozenDelivery);
    if (frozen) {
      if (route !== undefined && JSON.stringify(route) !== JSON.stringify(frozen)) {
        return unknown('scheduled result route disagrees with the original run');
      }
      route = frozen;
    }
  } catch {
    return unknown('scheduled result route could not be verified');
  }
  if (!route || (!route.users.length && !route.chats.length)) return undefined;
  const targets: ScheduleResultTarget[] = [
    ...route.users.map(id => ({ kind: 'user' as const, id })),
    ...route.chats.map(id => ({ kind: 'chat' as const, id })),
  ];
  let inspections: ReturnType<TurnSendLedger['inspect']>;
  try {
    inspections = ledger.inspect({ larkAppId: key.larkAppId, sessionId: key.sessionId });
  } catch {
    return unknown('scheduled result delivery receipts could not be verified');
  }
  let messageId: string | undefined;
  let missingFinal = false;
  for (const target of targets) {
    const prefix = scheduleResultTargetKeyPrefix(key.turnId, target, 'final');
    const targetRecords = inspections.filter(record => typeof record.turnId === 'string'
      && record.turnId.startsWith(`${prefix}:`));
    if (targetRecords.some(record => record.state === 'in_flight' || record.state === 'incomplete')) {
      return unknown(`scheduled result delivery for ${target.kind}:${target.id} has an unconfirmed final publication`);
    }
    const completed = targetRecords.filter(record => record.state === 'completed')
      .sort((a, b) => b.deliveredAtMs - a.deliveredAtMs)[0];
    const latestRejectedAtMs = targetRecords.reduce((latest, record) =>
      record.state === 'rejected' ? Math.max(latest, record.rejectedAtMs) : latest, 0);
    // A completed body only settles the target if no later content key records
    // a definite rejection. Ties stay unconfirmed; new writes receive a strictly
    // increasing per-target event time under their serialization lock.
    if (completed?.state === 'completed') {
      // Capacity replay must fail closed on ANY confirmed external effect,
      // even when a newer rejection controls the ordinary settlement below.
      messageId ??= completed.messageId;
      if (latestRejectedAtMs < completed.deliveredAtMs) continue;
    }
    missingFinal = true;
  }
  if (missingFinal && treatPartialAsUnknown && messageId) {
    return unknown('scheduled result was already delivered to some of its targets');
  }
  return missingFinal ? undefined : { state: 'delivered', messageId: messageId! };
}

export interface ScheduledSendInFlight {
  /** The daemon is still running its own final delivery for this turn. */
  daemonDelivering?: boolean;
  /** Settlement has waited SCHEDULED_SEND_IN_FLIGHT_LIMIT_MS for the sender. */
  expired?: boolean;
  /** A model replay must not repeat a private delivery that partly succeeded. */
  treatPartialAsUnknown?: boolean;
  /** An authenticated technical notice does not settle the scheduled result. */
  ignoreReceipt?(record: TurnSendLedgerRecord): boolean;
}

export function settleScheduledSend(
  dataDir: string,
  session: ScheduleSession,
  turnId: string,
  inFlight: ScheduledSendInFlight = {},
): ScheduledSendSettlement {
  const run = scheduledSessionRun(session, turnId);
  if (!run || !session.larkAppId || run.turnId !== turnId || parseScheduledTurnId(turnId) !== run.taskId) {
    return { state: 'ignored' };
  }
  const ledger = new TurnSendLedger(dataDir);
  const key = { sessionId: session.sessionId, larkAppId: session.larkAppId, turnId };
  const unknown = (error: string): ScheduledSendSettlement => ({ state: 'failed', taskId: run.taskId,
    runId: run.runId, errorCode: 'schedule_send_unknown', error });
  const readProtectedFinal = (): { completed: string[] | undefined; completedChatId?: string; uncertain: boolean } => {
    // Private result tasks execute in a synthetic virtual chat
    // (`schedule-private:<taskId>`) that the protected-output index does not
    // track (its key only accepts real oc_ chats); their receipts live in the
    // per-target schedule-result ledger. Absence there is not uncertainty.
    if (!/^oc_[A-Za-z0-9_-]{1,128}$/.test(session.chatId)) {
      return { completed: undefined, uncertain: false };
    }
    try {
      return new ProtectedResultStore(dataDir)
        .finalDeliveryStatus(key.larkAppId, key.sessionId, turnId, session.chatId,
          (session.projectRouteRevision ?? 1) > 1);
    } catch {
      // An unreadable current-chat index is not evidence of silence. Convert it
      // to explicit unknown accounting; a later reconciliation can observe a
      // repaired/completed record instead of abandoning this run after retries.
      return { completed: undefined, uncertain: true };
    }
  };
  const protectedDelivered = (
    final: { completed: string[]; completedChatId?: string },
  ): ScheduledSendSettlement => ({
    state: 'delivered', messageId: final.completed[0],
    ...(final.completedChatId && final.completedChatId !== session.chatId
      ? { targetChatId: final.completedChatId } : {}),
  });
  // A sender that is still delivering writes the receipt itself; its publication
  // is pending, not unknown, until it finishes or the wait expires. A confirmed
  // protected primary receipt is already a real external effect and wins even
  // when an older ordinary send is still settling or expired.
  // A torn/unsafe/unverifiable ledger record must settle as explicit unknown
  // accounting rather than throw out of reconciliation (which would leave the
  // run without a bookable outcome). ENOENT simply means no receipt yet.
  // A torn/unsafe/unverifiable ledger record must settle as explicit unknown
  // accounting rather than throw out of reconciliation (which would leave the
  // run without a bookable outcome). An ENOENT race (record unlinked between
  // existence check and read) simply means no receipt yet, not a failure.
  const readReceipt = (): { receipt?: TurnSendLedgerRecord; failure?: ScheduledSendSettlement } => {
    let receipt: TurnSendLedgerRecord | undefined;
    try {
      receipt = ledger.read(key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
      return { failure: unknown('scheduled send ledger record could not be verified') };
    }
    // Apply the caller's ignore predicate outside the read boundary so a
    // callback exception is not misattributed to an unverifiable ledger.
    if (receipt && inFlight.ignoreReceipt?.(receipt)) receipt = undefined;
    return { receipt };
  };
  const readPrivateReceipt = () => settlePrivateResultDelivery(
    dataDir, key, ledger, run.resultDelivery, unknown, inFlight.treatPartialAsUnknown,
  );
  const whileDelivering = (): ScheduledSendSettlement => {
    const ordinary = readReceipt();
    if (ordinary.receipt?.final) return { state: 'delivered', messageId: ordinary.receipt.final.messageId };
    const privateReceipt = readPrivateReceipt();
    if (privateReceipt?.state === 'delivered') return privateReceipt;
    const protectedFinal = readProtectedFinal();
    if (protectedFinal.completed?.length) return protectedDelivered({ ...protectedFinal, completed: protectedFinal.completed });
    // A still-running daemon owns the outcome until it expires; an unreadable
    // ordinary record is reported only on expiry, never as a premature failure.
    if (inFlight.expired) {
      return privateReceipt
        ?? ordinary.failure
        ?? unknown('scheduled final delivery was still in flight when settlement stopped waiting');
    }
    return { state: 'in_flight' };
  };
  const settle = (): ScheduledSendSettlement => {
    const ordinary = readReceipt();
    if (ordinary.receipt?.final) return { state: 'delivered', messageId: ordinary.receipt.final.messageId };
    const privateReceipt = readPrivateReceipt();
    if (privateReceipt) return privateReceipt;
    // Protected host delivery has its own receipt store and deliberately writes
    // neither the ordinary final ledger nor a ScheduleSendAttempt sidecar. A
    // confirmed primary receipt outranks older ordinary failures/publication
    // (including an unreadable ordinary record); uncertainty must likewise
    // outrank a definite rejection from another arm. Object-only deliveries have
    // no primary message receipt and remain silent.
    const protectedFinal = readProtectedFinal();
    if (protectedFinal.completed?.length) return protectedDelivered({ ...protectedFinal, completed: protectedFinal.completed });
    if (protectedFinal.uncertain) {
      return unknown('scheduled protected result delivery remains uncertain');
    }
    if (ordinary.failure) return ordinary.failure;
    const failure = readFailure(dataDir, session, turnId);
    if (failure) {
      const stillUnknown = failure.unknown && (failure.protectedHandoff === true
        || privatePublicationProgress(dataDir, session, turnId) !== 'settled');
      return { state: 'failed', taskId: run.taskId, runId: run.runId,
        errorCode: stillUnknown ? 'schedule_send_unknown' : 'schedule_send_rejected', error: failure.error };
    }
    // A hard kill (OOM/SIGKILL/lost response) after the provider request started
    // leaves a fenced publication or in-flight chunk marker without a final receipt
    // or failure sidecar: the message MAY have been delivered, so it must be
    // accounted as unknown — never silently dropped. A later receipt reconciles it.
    if (ordinary.receipt?.publication || ordinary.receipt?.nonIdempotentSequence?.inFlightStep !== undefined) {
      return unknown('scheduled final delivery ended with an unconfirmed provider publication');
    }
    return { state: 'silent' };
  };
  if (inFlight.daemonDelivering) return whileDelivering();
  const directory = ledger.sessionDirectory(session.sessionId);
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) return settle();
  // TurnSendLedger.execute holds the record lock for the whole provider call.
  try {
    return withFileLockSync(ledger.recordPath(key), settle, { maxWaitMs: 0 });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) return whileDelivering();
    throw error;
  }
}

export interface ScheduledDeliveryAccounting {
  /** Both return false once a newer run owns the task. */
  recordFailure(taskId: string, runId: string, error: string, errorCode: string): boolean;
  recordDelivered(taskId: string, runId: string, targetChatId?: string): boolean;
  /** Both return false while the run's execution-log row is not available. */
  markRunLogFailed(taskId: string, runId: string, failure: { error: string; errorCode: string }): boolean;
  markRunLogDelivered(taskId: string, runId: string, targetChatId?: string): boolean;
}

export type ScheduledDeliveryStep =
  | { next: 'in_flight' }
  | { next: 'retry_log'; delivery: ScheduledSendSettlement }
  | { next: 'settled'; delivery: ScheduledSendSettlement; superseded?: true };

/** The task row decides whether the run still owns its accounting and the
 * execution log follows that decision, so a superseded run's late observation
 * changes neither. Every write is idempotent; call again after `retry_log`. */
export function reconcileScheduledDelivery(
  dataDir: string,
  session: ScheduleSession,
  turnId: string,
  inFlight: ScheduledSendInFlight,
  accounting: ScheduledDeliveryAccounting,
): ScheduledDeliveryStep {
  const delivery = settleScheduledSend(dataDir, session, turnId, inFlight);
  if (delivery.state === 'in_flight') return { next: 'in_flight' };
  const run = scheduledSessionRun(session, turnId);
  if (!run || (delivery.state !== 'failed' && delivery.state !== 'delivered')) return { next: 'settled', delivery };
  const current = delivery.state === 'failed'
    ? accounting.recordFailure(run.taskId, run.runId, delivery.error, delivery.errorCode)
    : accounting.recordDelivered(run.taskId, run.runId, delivery.targetChatId);
  if (!current) return { next: 'settled', delivery, superseded: true };
  const logged = delivery.state === 'failed'
    ? accounting.markRunLogFailed(run.taskId, run.runId, { error: delivery.error, errorCode: delivery.errorCode })
    : accounting.markRunLogDelivered(run.taskId, run.runId, delivery.targetChatId);
  return logged ? { next: 'settled', delivery } : { next: 'retry_log', delivery };
}

/** The latest turn of each run that is still its task's latest run. A daemon
 * restart drops pending settlements, so these are settled again (idempotently)
 * on startup. A recovery turn continues its original run, so the turn it
 * replaced is not settled again. */
export function scheduledTurnsOfCurrentRuns<S extends ScheduleSession>(
  sessions: readonly S[],
  currentRunId: (taskId: string) => string | undefined,
): Array<{ session: S; turnId: string }> {
  const turns: Array<{ session: S; turnId: string }> = [];
  for (const session of sessions) {
    const runs = Object.entries(session.scheduledRuns ?? {});
    if (session.scheduledRun) runs.push([session.scheduledRun.turnId, session.scheduledRun]);
    const latest = new Map<string, string>();
    for (const [turnId, run] of runs) {
      if (run.turnId === turnId && currentRunId(run.taskId) === run.runId) {
        latest.set(JSON.stringify([run.taskId, run.runId]), turnId);
      }
    }
    for (const turnId of latest.values()) turns.push({ session, turnId });
  }
  return turns;
}

/** How long one accepted turn of a task may keep later message triggers
 *  queued. A turn that never reports its end (a wedged CLI, an adapter that
 *  lost the terminal) must not hold the task's trigger forever. */
export const SCHEDULED_TURN_OPEN_MAX_MS = 30 * 60_000;
/** Between a successful live injection and the worker's queue ACK the turn
 *  is only on the host ledger. Bridge that short gap with the dispatch time. */
export const SCHEDULED_TURN_ACK_GRACE_MS = 30_000;

type TurnOpenSession = {
  worker?: { killed?: boolean } | null;
  workerGeneration?: number;
  acceptedInputTurns?: Map<string, { workerGeneration: number; turnId: string; at: number }>;
  session: Pick<Session, 'scheduledRunOutstanding' | 'queuedActivationTail'
    | 'queuedActivationPending' | 'queuedActivationTurnId'>;
};

/**
 * Whether a turn of `taskId` is still inside this session's model run: the
 * live worker accepted it (queued behind other input or running) and it has
 * not reached its terminal, rejection or supersession yet. Dispatch alone
 * settles a scheduler run in about two seconds, long before the model has
 * even seen the prompt, so the scheduler asks this before it decides that a
 * new message trigger may fire instead of waiting in the task's queue slot.
 */
export function scheduledTaskTurnOpen(
  ds: TurnOpenSession,
  taskId: string,
  nowMs: number,
  dispatchedAt?: (turnId: string) => number | undefined,
): boolean {
  const liveWorker = !!ds.worker && !ds.worker.killed;
  if (liveWorker) {
    for (const entry of ds.acceptedInputTurns?.values() ?? []) {
      if (entry.workerGeneration !== ds.workerGeneration) continue;
      if (parseScheduledTurnId(entry.turnId) !== taskId) continue;
      if (nowMs - entry.at < SCHEDULED_TURN_OPEN_MAX_MS) return true;
    }
  }
  if (!dispatchedAt) return false;
  // A durable activation head/tail admits input without a worker ACK. It stays
  // real pending work through worker detach and replacement, so apply the
  // per-turn cap even while no live worker is installed. A restart has no
  // in-memory dispatch timestamp and intentionally retains the old behaviour.
  const hostActivationTurns = new Set(
    (ds.session.queuedActivationTail ?? []).map(entry => entry.turnId),
  );
  if (ds.session.queuedActivationPending && ds.session.queuedActivationTurnId) {
    hostActivationTurns.add(ds.session.queuedActivationTurnId);
  }
  for (const turnId of Object.keys(ds.session.scheduledRunOutstanding ?? {})) {
    if (parseScheduledTurnId(turnId) !== taskId) continue;
    // Already accepted (or settled) turns were decided above.
    if (liveWorker && [...ds.acceptedInputTurns?.values() ?? []].some(entry => entry.turnId === turnId)) continue;
    const at = dispatchedAt(turnId);
    const hostActivation = hostActivationTurns.has(turnId);
    if (!liveWorker && !hostActivation) continue;
    const openLimit = hostActivation
      ? SCHEDULED_TURN_OPEN_MAX_MS
      : SCHEDULED_TURN_ACK_GRACE_MS;
    if (at !== undefined && nowMs - at < openLimit) return true;
  }
  return false;
}
