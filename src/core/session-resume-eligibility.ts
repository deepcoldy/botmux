import type { Session } from '../types.js';
import { sessionHasLegacyTMatesRetirement, type LegacyTMatesSessionLike } from './legacy-tmates.js';
import { isSharedAdoptPersistedSession } from './shared-adopt.js';

export type ClosedSessionNonResumableError =
  | 'workspace_retired'
  | 'legacy_tmates_retirement'
  | 'deferred_unmaterialized'
  | 'adopt_unsupported';

export type SessionResumeEligibilityError = ClosedSessionNonResumableError | 'not_closed';

export type SessionResumeEligibility =
  | { resumable: true }
  | { resumable: false; error: SessionResumeEligibilityError };

export type ClosedSessionResumeEligibility =
  | { resumable: true }
  | { resumable: false; error: ClosedSessionNonResumableError }
  | { resumable: null; reason: 'deferred_binding_unobservable' };

export type DeferredTopicBindingPresence = boolean | 'unknown';

export type ResumeEligibilitySessionLike = LegacyTMatesSessionLike
  & {
    sessionId: string;
    status: 'active' | 'closed';
    title?: string;
    workspaceRetirement?: unknown;
    deferredScheduleRun?: unknown;
    adoptedFrom?: unknown;
    existingAppServerEndpoint?: string;
    sharedServer?: unknown;
  };

/**
 * Single source of truth for whether a persisted session row is eligible for
 * `resumeSession`. Both the daemon's `session-manager.ts` and `botmux list`
 * consume this predicate so CLI hints/JSON never recommend a `botmux resume`
 * command the daemon is guaranteed to refuse.
 */
export function evaluateSessionResumeEligibility(
  session: ResumeEligibilitySessionLike,
  deps: { hasDeferredTopicBinding: (sessionId: string) => boolean },
): SessionResumeEligibility {
  if (session.workspaceRetirement) {
    return { resumable: false, error: 'workspace_retired' };
  }
  if (sessionHasLegacyTMatesRetirement(session)) {
    return { resumable: false, error: 'legacy_tmates_retirement' };
  }
  if (session.status !== 'closed') {
    return { resumable: false, error: 'not_closed' };
  }
  // Auto-closed invisible schedule runs are audit records, not conversations.
  // Without a materialized binding, resuming one would wake a virtual chat-
  // scope anchor that no inbound Lark message can reach.
  if (session.deferredScheduleRun && !deps.hasDeferredTopicBinding(session.sessionId)) {
    return { resumable: false, error: 'deferred_unmaterialized' };
  }
  // Adopt sessions don't survive /close — the user's external pane and original
  // CLI pid have already moved on, and bringing the bridge back without a live
  // pane is meaningless.
  if (
    session.title?.startsWith('Adopt:')
    || isSharedAdoptPersistedSession(
      session as Pick<Session, 'adoptedFrom' | 'existingAppServerEndpoint' | 'sharedServer'>,
    )
  ) {
    return { resumable: false, error: 'adopt_unsupported' };
  }
  return { resumable: true };
}

/** Narrow wrapper for rows already known to have `status === 'closed'`.
 *  Accepts tri-state deferred binding observation so sandboxed/unreadable CLI
 *  probes report `resumable: null` instead of falsely declaring
 *  `deferred_unmaterialized`. */
export function evaluateClosedSessionResumeEligibility(
  session: ResumeEligibilitySessionLike,
  deps: { hasDeferredTopicBinding: (sessionId: string) => DeferredTopicBindingPresence },
): ClosedSessionResumeEligibility {
  if (session.workspaceRetirement) {
    return { resumable: false, error: 'workspace_retired' };
  }
  if (sessionHasLegacyTMatesRetirement(session)) {
    return { resumable: false, error: 'legacy_tmates_retirement' };
  }
  let deferredBindingUnknown = false;
  if (session.deferredScheduleRun) {
    const binding = deps.hasDeferredTopicBinding(session.sessionId);
    if (binding === false) {
      return { resumable: false, error: 'deferred_unmaterialized' };
    }
    if (binding === 'unknown') {
      deferredBindingUnknown = true;
    }
  }
  if (
    session.title?.startsWith('Adopt:')
    || isSharedAdoptPersistedSession(
      session as Pick<Session, 'adoptedFrom' | 'existingAppServerEndpoint' | 'sharedServer'>,
    )
  ) {
    return { resumable: false, error: 'adopt_unsupported' };
  }
  if (deferredBindingUnknown) {
    return { resumable: null, reason: 'deferred_binding_unobservable' };
  }
  return { resumable: true };
}
