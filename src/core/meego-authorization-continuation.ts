import type { DaemonSession } from './types.js';
import type { MeegoTenant } from '../services/bytedcli-home.js';
import { onMeegoLoginCompleted, onMeegoLoginNotSaved } from '../services/meego-auth.js';
import { logger } from '../utils/logger.js';
import {
  continueAfterExternalAuthorization,
  externalAuthorizationContinuationDeps,
  type ExternalAuthorizationContinuationDeps,
  type ExternalAuthorizationContinuationOutcome,
} from './external-authorization-continuation.js';

/** How long after a Meego link or consent card the blocked turn may still be
 *  continued automatically. The texts shown to the person and the agent name it. */
export const MEEGO_AUTHORIZATION_CONTINUATION_MS = 30 * 60_000;
const RETRY_MS = 5_000;

export function meegoAuthorizationContinuationPrompt(): string {
  return [
    '[BOTMUX_MEEGO_AUTHORIZATION_COMPLETED] The requesting actor completed Meego authorization.',
    'Retry the Meego step of the previous turn that was refused for missing authorization, then finish that turn; do not redo work already completed.',
    'Do not ask the actor to confirm authorization again.',
  ].join('\n');
}

export function meegoAuthorizationNotSavedPrompt(tenant?: MeegoTenant): string {
  const command = tenant ? `/login meego ${tenant}` : '/login meego';
  return [
    '[BOTMUX_MEEGO_AUTHORIZATION_NOT_SAVED] The requesting actor approved Meego, but this host could not save a usable login.',
    'Tell the actor plainly that their approval worked and the host failed to save it. Do not retry the Meego step, ask them to approve again, or claim authorization completed.',
    `Explain that the failure is in the daemon log and a bot admin should inspect it; after the host is fixed, the actor can send ${command} to retry.`,
  ].join('\n');
}

const meegoContinuationDeps = (prompt: () => string = meegoAuthorizationContinuationPrompt): ExternalAuthorizationContinuationDeps => ({
  ...externalAuthorizationContinuationDeps,
  supportsBackend: () => true,
  prompt,
});

/** The session can take the continuation later; anything else ends the wait. */
const RETRYABLE: ReadonlySet<ExternalAuthorizationContinuationOutcome> = new Set([
  'worker_not_ready', 'transferring', 'turn_in_progress', 'retry_unsubmitted',
]);

interface Wait {
  ds: DaemonSession;
  openId: string;
  tenant: string;
  turnId: string;
  humanAt: number | undefined;
  until: number;
  /** Which completion may resume this wait. Undefined keeps the generic
   *  factory semantics (either event channel); the production IPC caller always
   *  passes an explicit channel so the login-event and consent-click paths
   *  cannot trigger each other's waits. */
  channel?: 'meego-login-event' | 'shared-consent-click';
  terminal?: 'authorized' | 'not_saved';
  timer?: NodeJS.Timeout;
}

interface EventWatermark {
  at: number;
  id: number;
}

export interface MeegoEventBaseline {
  login: number;
  notSaved: number;
  consent: number;
}

export function createMeegoAuthorizationContinuation(deps: {
  continueAfter?: typeof continueAfterExternalAuthorization;
  now?: () => number;
  retryMs?: number;
} = {}) {
  const continueAfter = deps.continueAfter ?? continueAfterExternalAuthorization;
  const now = deps.now ?? Date.now;
  const retryMs = deps.retryMs ?? RETRY_MS;
  const waits = new Map<string, Wait>();
  // Completion/grant watermarks retain events that fired inside the async
  // auth/delivery window BEFORE register() created the wait (the event listener
  // had no wait to deliver to). register() reconciles a watermark at/after the
  // request start so that window cannot lose the continuation.
  const loginWatermarks = new Map<string, EventWatermark>();
  const notSavedWatermarks = new Map<string, EventWatermark>();
  const consentWatermarks = new Map<string, EventWatermark>();
  // One order across success, host failure and consent. Timestamps are only for
  // retention; if two terminal events share a millisecond, the later id wins.
  let eventId = 0;
  const loginWatermarkKey = (openId: string, tenant: string) => `${openId}\0${tenant}`;
  const consentWatermarkKey = (larkAppId: string, openId: string) => `${larkAppId}\0${openId}`;
  const pruneWatermarks = (map: Map<string, EventWatermark>, nowMs: number): void => {
    const cutoff = nowMs - MEEGO_AUTHORIZATION_CONTINUATION_MS;
    for (const [key, watermark] of map) if (watermark.at < cutoff) map.delete(key);
  };
  const keyOf = (ds: DaemonSession, openId: string) => JSON.stringify([ds.larkAppId, ds.session.sessionId, openId]);
  const current = (wait: Wait) => waits.get(keyOf(wait.ds, wait.openId)) === wait;
  // Channel isolation applies to post-registration events too: a login-link
  // wait is only resumed by the login completion, a consent wait only by the
  // consent click. Unchanneled waits (direct factory use / tests) accept both.
  const loginEventMatchesChannel = (wait: Wait): boolean =>
    wait.channel === undefined || wait.channel === 'meego-login-event';
  const consentClickMatchesChannel = (wait: Wait): boolean =>
    wait.channel === undefined || wait.channel === 'shared-consent-click';
  // Anything the session received after the blocked turn takes precedence over it.
  const superseded = ({ ds, turnId, humanAt }: Wait) => ds.lastCliInputTurnId !== turnId
    || ds.lastHumanMessageAt !== humanAt
    || Boolean(ds.pendingPrompt || ds.pendingFollowUps?.length || ds.pendingFollowUpTurnIds?.length);

  function drop(wait: Wait): void {
    if (wait.timer) clearTimeout(wait.timer);
    wait.timer = undefined;
    if (current(wait)) waits.delete(keyOf(wait.ds, wait.openId));
  }

  async function attempt(wait: Wait): Promise<void> {
    wait.timer = undefined;
    const outcome = await continueAfter(wait.ds, {
      turnId: wait.turnId,
      wait: { openId: wait.openId, turnIds: [wait.turnId] },
    }, meegoContinuationDeps(wait.terminal === 'not_saved'
      ? () => meegoAuthorizationNotSavedPrompt(wait.tenant === 'dcar' ? 'dcar' : undefined)
      : meegoAuthorizationContinuationPrompt), {
      fence: () => !current(wait) || superseded(wait) ? 'wait_superseded' : undefined,
      reserve: async () => current(wait),
      onDispatch: () => undefined,
    });
    if (RETRYABLE.has(outcome) && current(wait) && now() < wait.until) {
      wait.timer = setTimeout(() => void run(wait), Math.min(retryMs, wait.until - now()));
      wait.timer.unref?.();
      return;
    }
    drop(wait);
    logger.info(`[meego-auth] continuation ${wait.ds.session.sessionId.slice(0, 8)} turn=${wait.turnId}: ${outcome}`);
  }

  function run(wait: Wait): Promise<void> {
    return attempt(wait).catch(error => {
      drop(wait);
      logger.warn(`[meego-auth] continuation ${wait.ds.session.sessionId.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Starts the selected terminal continuation of every waiting turn that matches. */
  function settle(terminal: 'authorized' | 'not_saved', matches: (wait: Wait) => boolean): number {
    let started = 0;
    for (const wait of [...waits.values()]) {
      if (now() >= wait.until) { drop(wait); continue; }
      if (wait.terminal || !matches(wait)) continue;
      wait.terminal = terminal;
      started++;
      void run(wait);
    }
    return started;
  }

  return {
    /** Capture before starting the async auth request. Event ids, unlike wall
     * timestamps, make an event strictly before/after this snapshot unambiguous. */
    eventBaseline(openId: string, tenant: MeegoTenant | undefined, larkAppId: string): MeegoEventBaseline {
      const loginKey = loginWatermarkKey(openId, tenant ?? '');
      return {
        login: loginWatermarks.get(loginKey)?.id ?? 0,
        notSaved: notSavedWatermarks.get(loginKey)?.id ?? 0,
        consent: consentWatermarks.get(consentWatermarkKey(larkAppId, openId))?.id ?? 0,
      };
    },
    /**
     * Arm the wait for the blocked turn. `humanAt` is the human-activity clock
     * frozen by the caller BEFORE the async auth request/delivery, so a steer
     * that lands inside that window is detected instead of becoming the new
     * baseline. `since` is the request start used to reconcile an event that
     * fired before this wait existed. `channel` selects which completion may
     * reconcile the window: the Meego login event (link route) or the consent
     * click (shared-login route; an already-ready login must not bypass consent).
     * Returns false when the frozen baseline is already stale (a newer human
     * input arrived during the request window); in that case no wait is armed.
     */
    register(ds: DaemonSession, input: {
      openId: string;
      tenant?: MeegoTenant;
      turnId: string;
      humanAt?: number;
      since?: number;
      eventBaseline?: MeegoEventBaseline;
      channel?: 'meego-login-event' | 'shared-consent-click';
    }): boolean {
      const nowMs = now();
      for (const wait of [...waits.values()]) if (nowMs >= wait.until) drop(wait);
      pruneWatermarks(loginWatermarks, nowMs);
      pruneWatermarks(notSavedWatermarks, nowMs);
      pruneWatermarks(consentWatermarks, nowMs);
      const tenant = input.tenant ?? '';
      const key = keyOf(ds, input.openId);
      const existing = waits.get(key);
      if (existing?.ds === ds && existing.turnId === input.turnId && existing.tenant === tenant) return true;
      // A newer human message/steer landed while the auth request was in
      // flight: the blocked turn is no longer the latest human input.
      if (input.humanAt !== undefined && ds.lastHumanMessageAt !== input.humanAt) return false;
      const wait: Wait = {
        ds, openId: input.openId, tenant, turnId: input.turnId,
        humanAt: input.humanAt ?? ds.lastHumanMessageAt,
        until: nowMs + MEEGO_AUTHORIZATION_CONTINUATION_MS,
        ...(input.channel ? { channel: input.channel } : {}),
      };
      waits.set(key, wait);
      const since = input.since ?? nowMs;
      const loginKey = loginWatermarkKey(input.openId, tenant);
      const success = input.channel === 'shared-consent-click'
        ? consentWatermarks.get(consentWatermarkKey(ds.larkAppId, input.openId))
        : input.channel === 'meego-login-event'
          ? loginWatermarks.get(loginKey)
          : undefined;
      const failed = input.channel === 'meego-login-event' ? notSavedWatermarks.get(loginKey) : undefined;
      const successIsNew = success && (input.eventBaseline
        ? success.id > (input.channel === 'shared-consent-click' ? input.eventBaseline.consent : input.eventBaseline.login)
        // Legacy timestamp-only callers cannot distinguish a same-ms predecessor.
        : success.at > since);
      const failureIsNew = failed && (input.eventBaseline
        ? failed.id > input.eventBaseline.notSaved
        : failed.at > since);
      if (failureIsNew && (!successIsNew || failed.id > (success?.id ?? Number.NEGATIVE_INFINITY))) {
        // The link reached a terminal host-side failure before registration.
        wait.terminal = 'not_saved';
        void run(wait);
      } else if (successIsNew) {
        // The completion/grant already happened inside this request's window.
        wait.terminal = 'authorized';
        void run(wait);
      }
      return true;
    },
    loginCompleted(openId: string, tenant: MeegoTenant | undefined): number {
      const t = tenant ?? '';
      loginWatermarks.set(loginWatermarkKey(openId, t), { at: now(), id: ++eventId });
      return settle('authorized', wait => wait.openId === openId && wait.tenant === t && loginEventMatchesChannel(wait));
    },
    loginNotSaved(openId: string, tenant: MeegoTenant | undefined): number {
      const t = tenant ?? '';
      notSavedWatermarks.set(loginWatermarkKey(openId, t), { at: now(), id: ++eventId });
      return settle('not_saved', wait => wait.openId === openId && wait.tenant === t && loginEventMatchesChannel(wait));
    },
    consentGranted(larkAppId: string, openId: string): number {
      consentWatermarks.set(consentWatermarkKey(larkAppId, openId), { at: now(), id: ++eventId });
      return settle('authorized', wait => wait.ds.larkAppId === larkAppId && wait.openId === openId && consentClickMatchesChannel(wait));
    },
    dispose(): void {
      for (const wait of waits.values()) if (wait.timer) clearTimeout(wait.timer);
      waits.clear();
      loginWatermarks.clear();
      notSavedWatermarks.clear();
      consentWatermarks.clear();
    },
  };
}

export const meegoAuthorizationContinuation = createMeegoAuthorizationContinuation();
onMeegoLoginCompleted((openId, tenant) => { meegoAuthorizationContinuation.loginCompleted(openId, tenant); });
onMeegoLoginNotSaved((openId, tenant) => { meegoAuthorizationContinuation.loginNotSaved(openId, tenant); });
