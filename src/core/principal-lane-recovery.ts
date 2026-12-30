import type {
  PrincipalLaneCapacityRejectionNotice,
  PrincipalLaneDispatchUnknownNotice,
  Session,
  TrustedCaller,
} from '../types.js';

export interface PrincipalLaneDispatchUnknownStartupNotice {
  kind: 'principal_lane_dispatch_unknown';
  sessionId: string;
  recordId: string;
  turnId: string;
  caller?: TrustedCaller;
  detail: string;
}

export interface PrincipalLaneCapacityRejectionStartupNotice {
  kind: 'principal_lane_capacity_rejection';
  sessionId: string;
  recordId: string;
  turnId: string;
  caller?: TrustedCaller;
  reason: string;
  noticePending: boolean;
}

export interface PrincipalLaneRecoveryQuarantineStartupNotice {
  kind: 'principal_lane_recovery_quarantine';
  sessionId: string;
  reason: 'ambiguous_queue' | 'recovery_persistence_failure';
  detail: string;
}

export type PrincipalLanePersistedStartupNotice =
  | PrincipalLaneDispatchUnknownStartupNotice
  | PrincipalLaneCapacityRejectionStartupNotice;

export type PrincipalLaneStartupNotice =
  | PrincipalLanePersistedStartupNotice
  | PrincipalLaneRecoveryQuarantineStartupNotice;

export interface PrincipalLaneRecoveryResult {
  changed: boolean;
  quarantined: boolean;
  notices: PrincipalLanePersistedStartupNotice[];
  detail?: string;
}

export function principalLaneDispatchUnknownNoticeId(
  sessionId: string,
  turnId: string,
): string {
  return `principal-lane-dispatch-unknown:${sessionId}:${turnId}`;
}

export function principalLaneRetryableCapacityRejectionNoticeId(
  sessionId: string,
  turnId: string,
): string {
  return `principal-lane-capacity-retryable:${sessionId}:${turnId}`;
}

export function principalLaneCapacityRejectionNoticeId(
  sessionId: string,
  turnId: string,
): string {
  return `principal-lane-capacity-rejection:${sessionId}:${turnId}`;
}

function pendingStartupNotices(session: Session): PrincipalLanePersistedStartupNotice[] {
  const unknown = (session.principalLaneDispatchUnknownNotices ?? [])
    .filter(notice => notice.noticePending === true)
    .map(notice => ({
      kind: 'principal_lane_dispatch_unknown' as const,
      sessionId: session.sessionId,
      recordId: notice.id,
      turnId: notice.turnId,
      caller: structuredClone(notice.caller),
      detail: `Principal-lane turn ${notice.turnId} crossed the dispatch barrier; `
        + 'its outcome is unknown and it will not be replayed',
    }));
  const capacity = (session.principalLaneCapacityRejectionNotices ?? [])
    .filter(notice => notice.noticePending === true)
    .map(notice => ({
      kind: 'principal_lane_capacity_rejection' as const,
      sessionId: session.sessionId,
      recordId: notice.id,
      turnId: notice.turnId,
      caller: structuredClone(notice.caller),
      reason: notice.reason,
      noticePending: true,
    }));
  return [...unknown, ...capacity];
}

/** Remove one exact attempting FIFO head and create its durable notice in the
 * same caller-owned transaction. The returned row is never runnable again. */
export function terminalizePrincipalLaneAttemptingHead(
  session: Session,
  turnId: string,
  detectedAt: string,
): PrincipalLaneDispatchUnknownStartupNotice | undefined {
  const queued = session.principalLaneQueuedTurns;
  const head = queued?.[0];
  if (!head || head.turnId !== turnId || head.dispatchState !== 'attempting') return undefined;

  session.principalLaneQueuedTurns = queued.length > 1 ? queued.slice(1) : undefined;
  const notices = session.principalLaneDispatchUnknownNotices
    ?? (session.principalLaneDispatchUnknownNotices = []);
  const id = principalLaneDispatchUnknownNoticeId(session.sessionId, turnId);
  let durable = notices.find(notice => notice.id === id);
  if (!durable) {
    durable = {
      version: 1,
      id,
      turnId,
      caller: structuredClone(head.caller),
      detectedAt,
      noticePending: true,
    } satisfies PrincipalLaneDispatchUnknownNotice;
    notices.push(durable);
  }
  return {
    kind: 'principal_lane_dispatch_unknown',
    sessionId: session.sessionId,
    recordId: durable.id,
    turnId: durable.turnId,
    caller: structuredClone(durable.caller),
    detail: `Principal-lane turn ${durable.turnId} crossed the dispatch barrier; `
      + 'its outcome is unknown and it will not be replayed',
  };
}

/** Remove one exact attempting FIFO head after a known pre-dispatch permanent
 * capacity refusal. Unlike dispatch-unknown recovery, no worker IPC was
 * accepted; the durable notice retains the actual refusal reason. */
export function terminalizePrincipalLaneCapacityRejectionHead(
  session: Session,
  turnId: string,
  reason: string,
  detectedAt: string,
): PrincipalLaneCapacityRejectionStartupNotice | undefined {
  const queued = session.principalLaneQueuedTurns;
  const head = queued?.[0];
  if (!head || head.turnId !== turnId || head.dispatchState !== 'attempting') return undefined;

  session.principalLaneQueuedTurns = queued.length > 1 ? queued.slice(1) : undefined;
  const id = principalLaneCapacityRejectionNoticeId(session.sessionId, turnId);
  const notices = session.principalLaneCapacityRejectionNotices
    ?? (session.principalLaneCapacityRejectionNotices = []);
  let durable = notices.find(notice => notice.id === id);
  if (!durable) {
    durable = {
      version: 1,
      id,
      turnId,
      caller: structuredClone(head.caller),
      reason,
      detectedAt,
      noticePending: true,
    } satisfies PrincipalLaneCapacityRejectionNotice;
    notices.push(durable);
  }
  return {
    kind: 'principal_lane_capacity_rejection',
    sessionId: session.sessionId,
    recordId: durable.id,
    turnId: durable.turnId,
    caller: structuredClone(durable.caller),
    reason: durable.reason,
    noticePending: true,
  };
}

/** Boot reconciliation runs before registration/ingress. A prior daemon's
 * attempting head can no longer produce a trusted terminal edge, so it is
 * atomically terminalized and replaced by a durable notice. */
export function reconcilePrincipalLaneRecovery(
  session: Session,
  detectedAt: string,
): PrincipalLaneRecoveryResult {
  if (!session.principalLane || session.status !== 'active') {
    return { changed: false, quarantined: false, notices: [] };
  }
  const queued = session.principalLaneQueuedTurns ?? [];
  const attempting = queued
    .map((turn, index) => ({ turn, index }))
    .filter(item => item.turn.dispatchState === 'attempting');
  if (attempting.length > 1 || attempting.some(item => item.index !== 0)) {
    session.restoreQuarantinedAt ??= detectedAt;
    return {
      changed: true,
      quarantined: true,
      notices: pendingStartupNotices(session),
      detail: 'principal-lane FIFO contains ambiguous attempting records',
    };
  }

  let changed = false;
  if (attempting.length === 1) {
    changed = !!terminalizePrincipalLaneAttemptingHead(
      session,
      attempting[0]!.turn.turnId,
      detectedAt,
    );
  }
  return {
    changed,
    quarantined: false,
    notices: pendingStartupNotices(session),
  };
}
