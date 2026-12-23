import type { DaemonSession } from './types.js';
import type { CredentialRequestStatusResult } from '../platform/credential-request-client.js';
import type { TriggerUserAuthTool } from '../services/trigger-user-auth.js';
import { logger } from '../utils/logger.js';
import {
  continueAfterExternalAuthorization,
  externalAuthorizationContinuationDeps,
  type ExternalAuthorizationContinuationOutcome,
} from './external-authorization-continuation.js';

export const PLATFORM_AUTHORIZATION_WAIT_MS = 5 * 60_000;
export const PLATFORM_AUTHORIZATION_POLL_MS = [2_000, 3_000, 5_000] as const;
const CONTINUATION_RETRY_MS = 5_000;
const RETRYABLE: ReadonlySet<ExternalAuthorizationContinuationOutcome> = new Set([
  'worker_not_ready', 'transferring', 'turn_in_progress', 'retry_unsubmitted',
]);

export function platformAuthorizationContinuationPrompt(): string {
  return [
    '[BOTMUX_PLATFORM_AUTHORIZATION_COMPLETED] The requesting actor completed platform authorization.',
    'Retry only the step of the previous turn that was refused for missing platform authorization, then finish that turn; do not redo work already completed.',
    'Do not ask the actor to confirm authorization again.',
  ].join('\n');
}

export type AuthorizationCompletion = 'manual' | 'submitted' | 'unconfirmed';

interface Wait {
  ds: DaemonSession;
  openId: string;
  turnId: string;
  requestId: string;
  tools?: readonly TriggerUserAuthTool[];
  preserveWiderWait?: boolean;
  humanAt: number | undefined;
  lastInputAt: string | undefined;
  until: number;
  isCurrent: () => boolean;
  status: () => Promise<CredentialRequestStatusResult>;
  refresh: () => Promise<boolean>;
  completeCard: (completion: AuthorizationCompletion) => Promise<void>;
  autoContinue: boolean;
  /** Whether normal polling has begun; deferred delivery activates on its first successful card write. */
  activated: boolean;
  /** Exact register() input identities whose card writes have not settled yet. */
  pendingDeliveries?: Set<object>;
  ready?: boolean;
  refreshed?: boolean;
  nextPollIndex?: number;
  timer?: NodeJS.Timeout;
  /** Hard five-minute boundary; armed independently of the poll/retry timer so a
   *  hung in-flight status/refresh/dispatch await still closes the wait. */
  deadlineTimer?: NodeJS.Timeout;
  /** Terminal completion card has started; guarantees at most one card. */
  finishStarted?: boolean;
  /** This wait was retired by its own deadline while a refresh was still in
   *  flight. A late successful refresh may then report unconfirmed; a wait
   *  removed by replacement/human supersession never sets this and stays silent. */
  deadlineRetired?: RetiredContinuation;
}

type RetiredContinuationState = 'completed' | 'terminated';
interface RetiredContinuation {
  at: number;
  state: RetiredContinuationState;
  /** A non-auto completion card is not evidence of a submitted continuation. */
  submitted: boolean;
  /** Revoked on the next accepted request for this turn, even if it finishes first. */
  lateRefreshTurn?: string;
}

interface RegistrationInput extends Omit<Wait, 'until' | 'humanAt' | 'lastInputAt' | 'activated' | 'pendingDeliveries'> {
  humanAt?: number | undefined;
  lastInputAt?: string | undefined;
  /** Hold polling until start() confirms that this delivery actually wrote its card. */
  deferStart?: boolean;
}

/** A bounded, process-local authorization wait. Persistence is deliberately not
 * added: after a restart there is no automatic continuation, matching the safe
 * legacy behavior, and no old turn can be replayed from a stale request id. */
export function createPlatformAuthorizationContinuation(deps: {
  now?: () => number;
  continueAfter?: typeof continueAfterExternalAuthorization;
} = {}) {
  const now = deps.now ?? Date.now;
  const continueAfter = deps.continueAfter ?? continueAfterExternalAuthorization;
  const waits = new Map<string, Wait>();
  let closed = false;
  /** Retires a request after its continuation sequence ends:
   * - `completed`: genuinely submitted (or non-autoContinue completion card done);
   *   a late duplicate delivery stays suppressed without creating a fresh wait.
   * - `terminated`: superseded, expired, dispatch_unknown, or abandoned without
   *   confirmed submission; a late duplicate must neither report armed nor re-arm. */
  const retired = new Map<string, RetiredContinuation>();
  const CONTINUED_RETENTION_MS = 24 * 60 * 60_000;
  const keyOf = (wait: Pick<Wait, 'ds' | 'turnId' | 'requestId'>) =>
    JSON.stringify([wait.ds.larkAppId, wait.ds.session.sessionId, wait.turnId, wait.requestId]);

  const turnKeyOf = (wait: Pick<Wait, 'ds' | 'turnId'>) =>
    JSON.stringify([wait.ds.larkAppId, wait.ds.session.sessionId, wait.turnId]);

  function sameTurn(a: Wait, b: Wait): boolean {
    return a.ds.larkAppId === b.ds.larkAppId && a.ds.session.sessionId === b.ds.session.sessionId
      && a.turnId === b.turnId;
  }

  function retire(key: string, state: RetiredContinuationState, submitted = false): void {
    if (closed) return;
    const previous = retired.get(key);
    // Completed is never downgraded to terminated or a weaker completion kind.
    if (previous?.state === 'completed') return;
    retired.set(key, { at: now(), state, submitted: state === 'completed' && submitted });
  }

  function retiredResult(input: Pick<Wait, 'autoContinue'>, entry: RetiredContinuation | undefined): boolean {
    return entry?.state === 'completed' && (!input.autoContinue || entry.submitted);
  }

  /** Human/session identity liveness, independent of map ownership and time. */
  function identityLive(wait: Wait): boolean {
    try {
      return wait.isCurrent() && wait.ds.session.status === 'active'
        && wait.ds.lastHumanMessageAt === wait.humanAt
        && wait.ds.lastCliInputTurnId === wait.lastInputAt
        && !wait.ds.pendingPrompt && !wait.ds.pendingFollowUps?.length && !wait.ds.pendingFollowUpTurnIds?.length;
    } catch { return false; }
  }

  /** Owner + identity liveness independent of the five-minute time window. */
  function live(wait: Wait): boolean {
    if (closed || waits.get(keyOf(wait)) !== wait) return false;
    return identityLive(wait);
  }

  function current(wait: Wait): boolean {
    return now() < wait.until && live(wait);
  }

  function drop(wait: Wait, retireState?: RetiredContinuationState, submitted = false): void {
    if (wait.timer) clearTimeout(wait.timer);
    wait.timer = undefined;
    if (wait.deadlineTimer) clearTimeout(wait.deadlineTimer);
    wait.deadlineTimer = undefined;
    wait.pendingDeliveries?.clear();
    const key = keyOf(wait);
    if (waits.get(key) === wait) waits.delete(key);
    if (retireState) retire(key, retireState, submitted);
  }

  function schedule(wait: Wait, delay: number): void {
    if (closed) { drop(wait); return; }
    // A boundary crossing must go through the expiry decision (which may still
    // owe an unconfirmed card) rather than a silent drop that cancels deadline.
    if (now() >= wait.until) { expireWait(wait); return; }
    if (!live(wait)) { drop(wait, 'terminated'); return; }
    if (wait.timer) clearTimeout(wait.timer);
    wait.timer = setTimeout(() => { void run(wait); }, Math.min(delay, wait.until - now()));
    wait.timer.unref?.();
  }

  // Retire before the best-effort write: a slow or failed card must never
  // reopen dispatch, and a retryable attempt is not a completion. The guard
  // makes every expiry entry point (tick / deadline / register sweep) converge
  // on at most one completion card.
  async function finishWait(wait: Wait, completion: AuthorizationCompletion): Promise<void> {
    if (wait.finishStarted) return;
    wait.finishStarted = true;
    drop(wait, completion === 'unconfirmed' ? 'terminated' : 'completed', completion === 'submitted');
    try {
      await wait.completeCard(completion);
    } catch (error) {
      logger.warn(`[platform-auth] completion card not refreshed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Single expiry decision shared by the tick boundary, the hard deadline
   *  timer and the register() expired-wait sweep. A superseded wait ends
   *  silently; a wait whose credentials were refreshed tells the user the
   *  result is unconfirmed; one that never refreshed stays silent. */
  function expireWait(wait: Wait): void {
    if (wait.finishStarted) return;
    if (closed) { drop(wait); return; }
    if (!identityLive(wait)) { drop(wait, 'terminated'); return; }
    if (wait.refreshed) { void finishWait(wait, 'unconfirmed'); return; }
    // Own deadline retirement while refresh is still pending; the late refresh
    // continuation is allowed to turn this into the uncertain card.
    drop(wait, 'terminated');
    if (wait.ready) {
      const entry = retired.get(keyOf(wait));
      if (entry) {
        entry.lateRefreshTurn = turnKeyOf(wait);
        wait.deadlineRetired = entry;
      }
    }
  }

  /** Hard deadline callback: settle through the shared expiry decision. */
  function onDeadline(wait: Wait): void {
    if (closed || waits.get(keyOf(wait)) !== wait) return;
    expireWait(wait);
  }

  async function settleReady(wait: Wait): Promise<void> {
    if (closed) { drop(wait); return; }
    if (now() >= wait.until) { expireWait(wait); return; }
    if (!live(wait)) { drop(wait, 'terminated'); return; }
    try {
      if (!wait.refreshed) {
        const refreshed = await wait.refresh();
        if (!refreshed) {
          logger.warn(`[platform-auth] ready did not produce usable credentials for this turn; continuation abandoned`);
          drop(wait, 'terminated');
          return;
        }
        wait.refreshed = true;
      }
    } catch (error) {
      logger.warn(`[platform-auth] credential refresh after ready failed: ${error instanceof Error ? error.message : String(error)}`);
      drop(wait, 'terminated');
      return;
    }
    if (closed) { drop(wait); return; }
    if (!identityLive(wait)) { drop(wait, 'terminated'); return; }
    if (waits.get(keyOf(wait)) !== wait) {
      // Refresh resumed after the wait left the map. Only its own deadline
      // retirement may still produce the uncertain card; replacement by a newer
      // request (or another supersession) stays silent.
      if (wait.deadlineRetired?.lateRefreshTurn && retired.get(keyOf(wait)) === wait.deadlineRetired) {
        await finishWait(wait, 'unconfirmed');
      }
      return;
    }
    // Still the owner but the boundary passed: report the uncertain result.
    if (now() >= wait.until) { await finishWait(wait, 'unconfirmed'); return; }
    if (!live(wait)) { drop(wait, 'terminated'); return; }
    if (!wait.autoContinue) return finishWait(wait, 'manual');
    let dispatchedOutcome: 'submitted' | 'dispatch_unknown' | undefined;
    const outcome = await continueAfter(wait.ds, {
      turnId: wait.turnId,
      wait: { openId: wait.openId, turnIds: [wait.turnId] },
    }, {
      ...externalAuthorizationContinuationDeps,
      supportsBackend: () => true,
      prompt: platformAuthorizationContinuationPrompt,
    }, {
      fence: () => current(wait) ? undefined : 'wait_superseded',
      reserve: async () => current(wait),
      onDispatch: dispatchOutcome => {
        dispatchedOutcome = dispatchOutcome;
        retire(keyOf(wait), dispatchOutcome === 'submitted' ? 'completed' : 'terminated', dispatchOutcome === 'submitted');
      },
    });
    const confirmedSubmitted = (dispatchedOutcome ?? outcome) === 'submitted';
    if (waits.get(keyOf(wait)) !== wait) return;
    // A human/session change during dispatch supersedes the wait. Unless the
    // submission was already confirmed (that result stays truthful), end
    // silently so a stale completion card never reaches the conversation.
    if (!confirmedSubmitted && !identityLive(wait)) { drop(wait, 'terminated'); return; }
    if (!dispatchedOutcome && RETRYABLE.has(outcome) && current(wait) && now() < wait.until) {
      schedule(wait, CONTINUATION_RETRY_MS);
      return;
    }
    await finishWait(wait, confirmedSubmitted ? 'submitted' : 'unconfirmed');
    logger.info(`[platform-auth] continuation ${wait.ds.session.sessionId.slice(0, 8)} request=${wait.requestId}: ${outcome}`);
  }

  async function tick(wait: Wait): Promise<void> {
    wait.timer = undefined;
    // Superseded by human/session activity: the newer sequence owns the
    // conversation, so end silently without a stale completion card.
    if (!live(wait)) { drop(wait, 'terminated'); return; }
    // Time boundary: same decision as the hard deadline timer and the
    // register sweep (refreshed -> unconfirmed card; otherwise silent).
    if (now() >= wait.until) { expireWait(wait); return; }
    if (wait.ready) { await settleReady(wait); return; }
    const result = await wait.status().catch((error): CredentialRequestStatusResult =>
      ({ ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) }));
    if (!live(wait)) { drop(wait, 'terminated'); return; }
    if (now() >= wait.until) { expireWait(wait); return; }
    if (!result.ok) {
      if (result.reason === 'not_deployed' || result.reason === 'unbound') { drop(wait, 'terminated'); return; }
      // An indeterminate transport answer never authorizes anything. Retry only
      // inside the original five-minute window.
      schedule(wait, PLATFORM_AUTHORIZATION_POLL_MS[2]);
      return;
    }
    switch (result.status) {
      case 'pending': {
        const index = Math.min(wait.nextPollIndex ?? 1, PLATFORM_AUTHORIZATION_POLL_MS.length - 1);
        wait.nextPollIndex = Math.min(index + 1, PLATFORM_AUTHORIZATION_POLL_MS.length - 1);
        schedule(wait, PLATFORM_AUTHORIZATION_POLL_MS[index]);
        return;
      }
      case 'ready':
        wait.ready = true;
        await settleReady(wait);
        return;
      case 'expired':
      case 'cancelled':
        drop(wait, 'terminated');
        return;
    }
  }

  async function run(wait: Wait): Promise<void> {
    try { await tick(wait); }
    catch (error) {
      logger.warn(`[platform-auth] status wait failed: ${error instanceof Error ? error.message : String(error)}`);
      if (wait.refreshed && live(wait)) await finishWait(wait, 'unconfirmed');
      else drop(wait, 'terminated');
    }
  }

  return {
    register(input: RegistrationInput): boolean {
      // shutdown is terminal for this controller. In particular, a Lark card
      // delivery that resolves after close must not arm a fresh timer.
      if (closed) return false;
      const nowMs = now();
      // Expired waits converge on the same expiry decision as the timers so a
      // refreshed wait still gets its unconfirmed card regardless of which
      // entry point wins the race.
      for (const wait of [...waits.values()]) if (nowMs >= wait.until) expireWait(wait);
      const turn = turnKeyOf(input);
      let lateRefresh: RetiredContinuation | undefined;
      for (const [key, entry] of retired) {
        if (nowMs - entry.at >= CONTINUED_RETENTION_MS) retired.delete(key);
        else if (entry.lateRefreshTurn === turn) lateRefresh = entry;
      }
      const { deferStart = false, ...registration } = input;
      const wait: Wait = {
        ...registration,
        humanAt: input.humanAt ?? input.ds.lastHumanMessageAt,
        lastInputAt: input.lastInputAt ?? input.ds.lastCliInputTurnId,
        until: nowMs + PLATFORM_AUTHORIZATION_WAIT_MS,
        activated: !deferStart,
        ...(deferStart ? { pendingDeliveries: new Set<object>([input]) } : {}),
      };
      const key = keyOf(wait);
      const existing = waits.get(key);
      if (existing) {
        if (current(existing)) {
          // A schedule/manual wait lacks the attended identity refresh contract;
          // never let an attended duplicate inherit or upgrade that false promise.
          if (input.autoContinue && !existing.autoContinue) return false;
          if (deferStart) (existing.pendingDeliveries ??= new Set<object>()).add(input);
          return true;
        }
        expireWait(existing);
        return false;
      }
      const prev = retired.get(key);
      if (prev) return retiredResult(input, prev);
      if (wait.humanAt !== input.ds.lastHumanMessageAt || wait.lastInputAt !== input.ds.lastCliInputTurnId
        || !wait.isCurrent()) return false;
      // 仅按需绑定的 Lark 请求保留同轮未覆盖的等待，其他入口沿用原替换逻辑。
      for (const other of [...waits.values()]) {
        if (sameTurn(other, wait)) {
          const tools = wait.tools;
          if (wait.preserveWiderWait && tools && other.tools?.some(tool => !tools.includes(tool)) && current(other)) return false;
          drop(other, 'terminated');
        }
      }
      waits.set(key, wait);
      // Independent hard deadline: survives the poll/retry timer being cleared
      // while a status/refresh/dispatch await is in flight, so a hung step can
      // never retain the wait past the window.
      wait.deadlineTimer = setTimeout(() => { void onDeadline(wait); }, Math.max(0, wait.until - nowMs));
      wait.deadlineTimer.unref?.();
      // A deferred delivery has no poll timer, but still expires autonomously so
      // a permanently hung card write cannot retain the request indefinitely.
      schedule(wait, wait.activated ? PLATFORM_AUTHORIZATION_POLL_MS[0] : PLATFORM_AUTHORIZATION_WAIT_MS);
      // schedule() can still reject a request, e.g. while a prompt is pending.
      if (waits.get(key) !== wait) return false;
      if (lateRefresh) delete lateRefresh.lateRefreshTurn;
      return true;
    },
    /** Lark beforeWrite fence for one in-flight card registration. */
    registrationCurrent(input: RegistrationInput): boolean {
      if (closed) return false;
      const key = keyOf(input);
      const wait = waits.get(key);
      if (!wait) return retiredResult(input, retired.get(key));
      return wait.pendingDeliveries?.has(input) === true && current(wait);
    },
    /** Confirm one exact card delivery. A held Wait starts on its first successful
     * delivery; concurrent duplicates only release their own registration lease. */
    start(input: RegistrationInput): boolean {
      if (closed) return false;
      const key = keyOf(input);
      const wait = waits.get(key);
      if (!wait) return retiredResult(input, retired.get(key));
      const pending = wait.pendingDeliveries;
      if (!pending?.has(input)) return false;
      pending.delete(input);
      if (!current(wait)) {
        // Expiry must still settle an already-refreshed wait (unconfirmed card);
        // identity supersession stays silent. Never cancel the deadline here.
        expireWait(wait);
        return false;
      }
      if (wait.activated) return true;
      // If the registering delivery failed but a duplicate succeeded, the live
      // Wait must use the successful delivery's callbacks (especially its card).
      // A non-auto first writer may supply completeCard, but must not downgrade
      // an attended registration's continuation policy or stronger refresh.
      const preserveAttendedRefresh = wait.autoContinue && !input.autoContinue;
      const prevIsCurrent = wait.isCurrent;
      wait.ds = input.ds;
      wait.openId = preserveAttendedRefresh ? wait.openId : input.openId;
      wait.isCurrent = preserveAttendedRefresh ? () => prevIsCurrent() && input.isCurrent() : input.isCurrent;
      wait.status = input.status;
      wait.refresh = preserveAttendedRefresh ? wait.refresh : input.refresh;
      wait.completeCard = input.completeCard;
      wait.autoContinue = wait.autoContinue || input.autoContinue;
      wait.activated = true;
      schedule(wait, PLATFORM_AUTHORIZATION_POLL_MS[0]);
      return waits.get(key) === wait;
    },
    /** Roll back only this delivery's registration. Never use close() here:
     * the production controller is shared by every bot and session. */
    cancel(input: RegistrationInput): boolean {
      const key = keyOf(input);
      const wait = waits.get(key);
      const pending = wait?.pendingDeliveries;
      if (!wait || !pending?.delete(input)) return false;
      if (!wait.activated && pending.size === 0) drop(wait);
      return true;
    },
    close(): void {
      closed = true;
      for (const wait of [...waits.values()]) drop(wait);
      waits.clear();
      retired.clear();
    },
    /** @internal test-only: production shutdown is deliberately irreversible. */
    resetForTest(): void {
      for (const wait of [...waits.values()]) drop(wait);
      waits.clear();
      retired.clear();
      closed = false;
    },
    /** @internal test-only */
    size(): number { return waits.size; },
  };
}

export const platformAuthorizationContinuation = createPlatformAuthorizationContinuation();
