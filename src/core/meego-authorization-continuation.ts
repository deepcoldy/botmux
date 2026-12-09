import type { DaemonSession } from './types.js';
import type { MeegoTenant } from '../services/bytedcli-home.js';
import { onMeegoLoginCompleted } from '../services/meego-auth.js';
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

const meegoContinuationDeps = (): ExternalAuthorizationContinuationDeps => ({
  ...externalAuthorizationContinuationDeps,
  supportsBackend: () => true,
  prompt: meegoAuthorizationContinuationPrompt,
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
  authorized?: true;
  timer?: NodeJS.Timeout;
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
  const loginWatermarks = new Map<string, number>();
  const consentWatermarks = new Map<string, number>();
  const loginWatermarkKey = (openId: string, tenant: string) => `${openId}\0${tenant}`;
  const consentWatermarkKey = (larkAppId: string, openId: string) => `${larkAppId}\0${openId}`;
  const pruneWatermarks = (map: Map<string, number>, nowMs: number): void => {
    const cutoff = nowMs - MEEGO_AUTHORIZATION_CONTINUATION_MS;
    for (const [key, at] of map) if (at < cutoff) map.delete(key);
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
    }, meegoContinuationDeps(), {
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

  /** Starts the continuation of every waiting turn that matches; returns how many. */
  function authorize(matches: (wait: Wait) => boolean): number {
    let started = 0;
    for (const wait of [...waits.values()]) {
      if (now() >= wait.until) { drop(wait); continue; }
      if (wait.authorized || !matches(wait)) continue;
      wait.authorized = true;
      started++;
      void run(wait);
    }
    return started;
  }

  return {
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
      channel?: 'meego-login-event' | 'shared-consent-click';
    }): boolean {
      const nowMs = now();
      for (const wait of [...waits.values()]) if (nowMs >= wait.until) drop(wait);
      pruneWatermarks(loginWatermarks, nowMs);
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
      const reconcileAt = input.channel === 'shared-consent-click'
        ? consentWatermarks.get(consentWatermarkKey(ds.larkAppId, input.openId))
        : input.channel === 'meego-login-event'
          ? loginWatermarks.get(loginWatermarkKey(input.openId, tenant))
          : undefined;
      if (reconcileAt !== undefined && reconcileAt >= since) {
        // The completion/grant already happened inside this request's window.
        wait.authorized = true;
        void run(wait);
      }
      return true;
    },
    loginCompleted(openId: string, tenant: MeegoTenant | undefined): number {
      const t = tenant ?? '';
      loginWatermarks.set(loginWatermarkKey(openId, t), now());
      return authorize(wait => wait.openId === openId && wait.tenant === t && loginEventMatchesChannel(wait));
    },
    consentGranted(larkAppId: string, openId: string): number {
      consentWatermarks.set(consentWatermarkKey(larkAppId, openId), now());
      return authorize(wait => wait.ds.larkAppId === larkAppId && wait.openId === openId && consentClickMatchesChannel(wait));
    },
    dispose(): void {
      for (const wait of waits.values()) if (wait.timer) clearTimeout(wait.timer);
      waits.clear();
      loginWatermarks.clear();
      consentWatermarks.clear();
    },
  };
}

export const meegoAuthorizationContinuation = createMeegoAuthorizationContinuation();
onMeegoLoginCompleted((openId, tenant) => { meegoAuthorizationContinuation.loginCompleted(openId, tenant); });
