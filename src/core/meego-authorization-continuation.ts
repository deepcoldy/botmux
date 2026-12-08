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
  const keyOf = (ds: DaemonSession, openId: string) => JSON.stringify([ds.larkAppId, ds.session.sessionId, openId]);
  const current = (wait: Wait) => waits.get(keyOf(wait.ds, wait.openId)) === wait;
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
    /** The turn stopped because `openId` has not authorized Meego yet. A newer
     *  turn of the same person in the same session replaces it. */
    register(ds: DaemonSession, input: { openId: string; tenant?: MeegoTenant; turnId: string }): void {
      for (const wait of [...waits.values()]) if (now() >= wait.until) drop(wait);
      const tenant = input.tenant ?? '';
      const existing = waits.get(keyOf(ds, input.openId));
      if (existing?.ds === ds && existing.turnId === input.turnId && existing.tenant === tenant) return;
      waits.set(keyOf(ds, input.openId), {
        ds, openId: input.openId, tenant, turnId: input.turnId, humanAt: ds.lastHumanMessageAt,
        until: now() + MEEGO_AUTHORIZATION_CONTINUATION_MS,
      });
    },
    loginCompleted(openId: string, tenant: MeegoTenant | undefined): number {
      return authorize(wait => wait.openId === openId && wait.tenant === (tenant ?? ''));
    },
    consentGranted(larkAppId: string, openId: string): number {
      return authorize(wait => wait.ds.larkAppId === larkAppId && wait.openId === openId);
    },
    dispose(): void {
      for (const wait of waits.values()) if (wait.timer) clearTimeout(wait.timer);
      waits.clear();
    },
  };
}

export const meegoAuthorizationContinuation = createMeegoAuthorizationContinuation();
onMeegoLoginCompleted((openId, tenant) => { meegoAuthorizationContinuation.loginCompleted(openId, tenant); });
