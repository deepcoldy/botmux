import type { TrustedCaller } from '../types.js';
import { speakerOf, withSpeaker, type TurnSpeaker } from './turn-speakers.js';

export interface TurnAuthorityIdentity {
  /** Authenticated collaborative input must wait even when sent by the same caller. */
  queueAfterActiveTurn?: true;
  turnId?: string;
  identityTurnId?: string;
  dispatchAttempt?: number;
  /** The exact input history is no longer available (for example after PID-marker
   * recovery), or an adopted input cannot be represented by `speakers`. Owner
   * fallback must fail closed while this logical execution remains active. */
  provenanceIncomplete?: true;
  caller?: TrustedCaller;
  /** Stable controller of the surrounding task/session. The active caller may
   * be a reviewer bot or scheduled continuation, but that must not demote the
   * authenticated task owner into a cross-principal proposer. */
  controller?: TrustedCaller;
}

export interface ActiveTurnAuthoritySnapshot extends TurnAuthorityIdentity {
  started: boolean;
  reservedAtMs: number;
  /** Humans whose messages are in this turn, in order of their latest message. */
  speakers?: readonly TurnSpeaker[];
  /** Monotonic for the life of this active execution; cleared only with it. */
  provenanceIncomplete?: true;
}

function mayControlActiveTurn(
  active: ActiveTurnAuthoritySnapshot,
  incoming: TurnAuthorityIdentity,
): boolean {
  return compatibleAuthorityPrincipal(active.caller, incoming.caller)
    || (!!active.controller
      && !!incoming.caller
      && sameTrustedPrincipal(active.controller, incoming.caller));
}

function frozenCaller(caller: TrustedCaller | undefined): TrustedCaller | undefined {
  return caller ? Object.freeze({
    ...caller,
    ...(caller.taskContinuation
      ? { taskContinuation: Object.freeze({ ...caller.taskContinuation }) }
      : {}),
  }) : undefined;
}

export function compatibleAuthorityPrincipal(
  left: TrustedCaller | undefined,
  right: TrustedCaller | undefined,
): boolean {
  // Legacy/non-IM transports historically carry no caller on either side and
  // still need serial turn delivery. A one-sided absence is different: it must
  // not downgrade a known authenticated authority into an unknown caller.
  if (!left && !right) return true;
  return sameTrustedPrincipal(left, right);
}

/** Compare the authenticated principal, not the message/turn envelope. */
export function sameTrustedPrincipal(
  left: TrustedCaller | undefined,
  right: TrustedCaller | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.requestLarkAppId !== right.requestLarkAppId) return false;
  if (left.senderType !== right.senderType) return false;
  const leftContinuation = left.taskContinuation;
  const rightContinuation = right.taskContinuation;
  // A followed cross-chat reply keeps the peer bot as the immediate actor, but
  // its bounded source turn is an independent execution principal. Two replies
  // from the same bot must not gain same-principal authority merely because the
  // immediate actor matches: that would let one human/source turn steer or
  // merge into another while retaining the first continuation's credentials.
  if (leftContinuation || rightContinuation) {
    if (!leftContinuation || !rightContinuation) return false;
    if (leftContinuation.appId !== rightContinuation.appId
      || leftContinuation.openId !== rightContinuation.openId
      || leftContinuation.sourceSessionId !== rightContinuation.sourceSessionId
      || leftContinuation.sourceTurnId !== rightContinuation.sourceTurnId) return false;
  }
  const leftSource = left.source ?? 'interactive';
  const rightSource = right.source ?? 'interactive';
  if (leftSource !== rightSource) return false;
  if (leftSource === 'schedule_creator') {
    return left.taskId === right.taskId
      && !!left.taskId
      && left.requestUserOpenId === right.requestUserOpenId
      && left.requestUserUnionId === right.requestUserUnionId;
  }
  if (left.requestUserUnionId && right.requestUserUnionId) {
    return left.requestUserUnionId === right.requestUserUnionId;
  }
  return !!left.requestUserOpenId
    && left.requestUserOpenId === right.requestUserOpenId;
}

/** Group "queue other people's messages" rule: an input marked by the daemon
 * waits when the running turn belongs to a different principal. An unknown
 * owner counts as different, so nobody's request runs under a borrowed identity. */
export function waitsBehindOtherSender(
  input: { queueIfOtherSender?: true; turnId?: string; trustedCaller?: TrustedCaller },
  active: Pick<ActiveTurnAuthoritySnapshot, 'turnId' | 'caller'> | undefined,
): boolean {
  return input.queueIfOtherSender === true
    && !!active && active.turnId !== input.turnId
    && !sameTrustedPrincipal(active.caller, input.trustedCaller);
}

/** A same-principal follow-up can arrive behind another sender's serial item
 * from this group mode. Keep it inside that FIFO boundary instead of letting it
 * type-ahead into the turn that eventually owns the queue head. Schedules,
 * durable deliveries and continuations have their own lanes and are ignored. */
export function hasQueuedOtherSenderAhead(
  input: { queueIfOtherSender?: true; trustedCaller?: TrustedCaller },
  pending: ReadonlyArray<{ queueIfOtherSender?: true; trustedCaller?: TrustedCaller }>,
): boolean {
  return input.queueIfOtherSender === true
    && pending.some(item => item.queueIfOtherSender === true
      && !sameTrustedPrincipal(item.trustedCaller, input.trustedCaller));
}

/**
 * One immutable authority tuple for the turn that currently owns the CLI.
 *
 * A same-principal steer may replace the turn envelope only when that input
 * actually crosses the CLI submission edge. A different principal stays
 * queued in this worker until the active authority reaches a terminal boundary.
 * Operations that change controller ownership may affect only the next reserve;
 * they must never rewrite an authority tuple that is already in flight. The
 * current codebase has no existing-session owner-change operation; any future
 * addition must preserve this invariant explicitly.
 */
export class ActiveTurnAuthority {
  private active?: ActiveTurnAuthoritySnapshot;
  private executionActive = false;
  /** Exact turn most recently released, used to distinguish a normal release
   * from a same-turn authority restoration that lost its in-memory history. */
  private lastReleased?: ActiveTurnAuthoritySnapshot;

  constructor(private readonly onActiveEnvelopeChanged?: (previousTurnId: string, turnId: string) => void) {}

  /** Only a live execution can pass its output policy to an interruption.
   * Reservations and turns started after release have no execution to inherit. */
  private notifyActiveEnvelopeChanged(previous: ActiveTurnAuthoritySnapshot | undefined): void {
    if (this.executionActive && previous?.turnId && this.active?.turnId
      && previous.turnId !== this.active.turnId) {
      this.onActiveEnvelopeChanged?.(previous.turnId, this.active.turnId);
    }
  }

  snapshot(): ActiveTurnAuthoritySnapshot | undefined {
    if (!this.active) return undefined;
    return {
      ...this.active,
      ...(this.active.caller ? { caller: { ...this.active.caller } } : {}),
      ...(this.active.controller ? { controller: { ...this.active.controller } } : {}),
    };
  }

  speakers(): TurnSpeaker[] {
    return [...(this.active?.speakers ?? [])];
  }

  /** Whether this exact turn/attempt is the one most recently released. */
  matchesLastRelease(identity: { turnId?: string; dispatchAttempt?: unknown }): boolean {
    const dispatchAttempt = typeof identity.dispatchAttempt === 'number' ? identity.dispatchAttempt : undefined;
    return !!identity.turnId && this.lastReleased?.turnId === identity.turnId
      && this.lastReleased.dispatchAttempt === dispatchAttempt;
  }

  identity(): TurnAuthorityIdentity {
    if (!this.active) return {};
    return {
      ...(this.active.caller ? { caller: this.active.caller } : {}),
      ...(this.active.controller ? { controller: this.active.controller } : {}),
      ...(this.active.turnId ? { turnId: this.active.turnId } : {}),
      ...(this.active.identityTurnId ? { identityTurnId: this.active.identityTurnId } : {}),
      ...(this.active.dispatchAttempt !== undefined
        ? { dispatchAttempt: this.active.dispatchAttempt }
        : {}),
      ...(this.active.provenanceIncomplete ? { provenanceIncomplete: true } : {}),
    };
  }

  /** Reserve before an asynchronous startup/write preparation can yield. */
  reserve(identity: TurnAuthorityIdentity, nowMs = Date.now()): boolean {
    if (!identity.turnId) return false;
    if (this.active) {
      return !this.blocks(identity);
    }
    this.lastReleased = undefined;
    this.active = Object.freeze({
      turnId: identity.turnId,
      ...(identity.identityTurnId ? { identityTurnId: identity.identityTurnId } : {}),
      ...(identity.dispatchAttempt !== undefined
        ? { dispatchAttempt: identity.dispatchAttempt }
        : {}),
      ...(identity.provenanceIncomplete ? { provenanceIncomplete: true } : {}),
      ...(identity.caller ? { caller: frozenCaller(identity.caller) } : {}),
      ...(identity.controller ? { controller: frozenCaller(identity.controller) } : {}),
      speakers: withSpeaker(undefined, speakerOf(identity)),
      started: false,
      reservedAtMs: nowMs,
    });
    return true;
  }

  /**
   * Replace only the active turn envelope while retaining the authenticated
   * principal that opened the in-flight turn. This is the compatibility path
   * for cross-principal type-ahead when isolation is disabled: the incoming
   * message owns reply/turn attribution, but tools must continue to run as the
   * principal whose work is already executing.
   *
   * The caller decides whether this policy is allowed. Enforcing paths must
   * continue to use reserve()/markStarted(), which reject a different caller.
   */
  adoptEnvelopePreservingPrincipal(
    identity: TurnAuthorityIdentity,
    nowMs = Date.now(),
  ): boolean {
    if (!identity.turnId) return false;
    const active = this.active;
    const speaker = speakerOf(identity);
    // `speakers` can represent only ordinary human IM input. A later bot,
    // schedule/recovery caller, or callerless input adopted under an existing
    // principal must permanently revoke owner fallback for this execution.
    const provenanceIncomplete = active?.provenanceIncomplete === true
      || identity.provenanceIncomplete === true || (!!active && !speaker);
    this.active = Object.freeze({
      turnId: identity.turnId,
      ...(active
        ? { identityTurnId: active.identityTurnId ?? active.turnId }
        : identity.identityTurnId ? { identityTurnId: identity.identityTurnId } : {}),
      ...(identity.dispatchAttempt !== undefined
        ? { dispatchAttempt: identity.dispatchAttempt }
        : {}),
      ...(active
        ? active.caller ? { caller: active.caller } : {}
        : identity.caller
        ? { caller: frozenCaller(identity.caller) }
        : {}),
      ...(active?.controller
        ? { controller: active.controller }
        : identity.controller
        ? { controller: frozenCaller(identity.controller) }
        : {}),
      ...(provenanceIncomplete ? { provenanceIncomplete: true } : {}),
      speakers: withSpeaker(active?.speakers, speaker),
      started: false,
      reservedAtMs: nowMs,
    });
    this.notifyActiveEnvelopeChanged(active);
    return true;
  }

  /** Mark the reserved tuple as having crossed the literal CLI submission edge. */
  markStarted(identity: TurnAuthorityIdentity): boolean {
    if (!this.active) return false;
    if (!this.matches(identity)) {
      if (this.blocks(identity)) return false;
      const previous = this.active;
      this.active = Object.freeze({
        turnId: identity.turnId,
        ...(identity.identityTurnId ? { identityTurnId: identity.identityTurnId } : {}),
        ...(identity.dispatchAttempt !== undefined
          ? { dispatchAttempt: identity.dispatchAttempt }
          : {}),
        ...(previous.provenanceIncomplete || identity.provenanceIncomplete
          ? { provenanceIncomplete: true } : {}),
        ...(identity.caller ? { caller: frozenCaller(identity.caller) } : {}),
        ...(this.active.controller
          ? { controller: this.active.controller }
          : identity.controller
          ? { controller: frozenCaller(identity.controller) }
          : {}),
        speakers: withSpeaker(previous.speakers, speakerOf(identity)),
        started: true,
        reservedAtMs: Date.now(),
      });
      this.notifyActiveEnvelopeChanged(previous);
      this.executionActive = true;
      return true;
    }
    if (!this.active.started) this.active = Object.freeze({ ...this.active, started: true });
    this.executionActive = true;
    return true;
  }

  blocks(identity: TurnAuthorityIdentity): boolean {
    return !!this.active
      && !this.matches(identity)
      && (identity.queueAfterActiveTurn === true || !mayControlActiveTurn(this.active, identity));
  }

  /**
   * Raw passthrough input carries no trusted caller. While a turn is active it
   * is an operation on that turn and must inherit its authority rather than
   * replacing a known caller with an unattributed tuple. At idle, the raw turn
   * becomes the authority owner in the same way as legacy caller-less input.
   */
  inheritOrStartControl(
    turnId: string | undefined,
    nowMs = Date.now(),
    controller?: TrustedCaller,
  ): boolean {
    if (this.active || !turnId) return true;
    const identity = { turnId, ...(controller ? { controller } : {}) };
    return this.reserve(identity, nowMs) && this.markStarted(identity);
  }

  matches(identity: TurnAuthorityIdentity): boolean {
    return !!this.active
      && !!identity.turnId
      && this.active.turnId === identity.turnId
      && this.active.dispatchAttempt === identity.dispatchAttempt;
  }

  /** Release only for the exact active tuple; stale terminals are harmless. */
  releaseExact(identity: TurnAuthorityIdentity): ActiveTurnAuthoritySnapshot | undefined {
    if (!this.matches(identity)) return undefined;
    return this.clear();
  }

  clear(): ActiveTurnAuthoritySnapshot | undefined {
    const prior = this.active;
    if (prior) this.lastReleased = prior;
    this.active = undefined;
    this.executionActive = false;
    return prior;
  }
}
