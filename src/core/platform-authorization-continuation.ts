import type { DaemonSession } from './types.js';
import type { CredentialRequestStatusResult } from '../platform/credential-request-client.js';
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

interface Wait {
  ds: DaemonSession;
  openId: string;
  turnId: string;
  requestId: string;
  humanAt: number | undefined;
  lastInputAt: string | undefined;
  until: number;
  isCurrent: () => boolean;
  status: () => Promise<CredentialRequestStatusResult>;
  refresh: () => Promise<boolean>;
  completeCard: () => Promise<void>;
  autoContinue: boolean;
  ready?: boolean;
  refreshed?: boolean;
  cardRendered?: boolean;
  nextPollIndex?: number;
  timer?: NodeJS.Timeout;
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
  /** Retires a request after its one continuation sequence. A late duplicate
   * delivery must not create a fresh wait after the active entry was cleaned. */
  const continued = new Map<string, number>();
  const CONTINUED_RETENTION_MS = 24 * 60 * 60_000;
  const keyOf = (wait: Pick<Wait, 'ds' | 'turnId' | 'requestId'>) =>
    JSON.stringify([wait.ds.larkAppId, wait.ds.session.sessionId, wait.turnId, wait.requestId]);

  function current(wait: Wait): boolean {
    if (closed || waits.get(keyOf(wait)) !== wait) return false;
    try {
      return now() < wait.until && wait.isCurrent() && wait.ds.session.status === 'active'
        && wait.ds.lastHumanMessageAt === wait.humanAt
        && wait.ds.lastCliInputTurnId === wait.lastInputAt
        && !wait.ds.pendingPrompt && !wait.ds.pendingFollowUps?.length && !wait.ds.pendingFollowUpTurnIds?.length;
    } catch { return false; }
  }

  function drop(wait: Wait): void {
    if (wait.timer) clearTimeout(wait.timer);
    wait.timer = undefined;
    if (waits.get(keyOf(wait)) === wait) waits.delete(keyOf(wait));
  }

  function schedule(wait: Wait, delay: number): void {
    if (closed || !current(wait) || now() >= wait.until) { drop(wait); return; }
    if (wait.timer) clearTimeout(wait.timer);
    wait.timer = setTimeout(() => { void run(wait); }, Math.min(delay, wait.until - now()));
    wait.timer.unref?.();
  }

  async function settleReady(wait: Wait): Promise<void> {
    if (!current(wait)) { drop(wait); return; }
    try {
      if (!wait.refreshed) {
        const refreshed = await wait.refresh();
        if (!refreshed) {
          logger.warn(`[platform-auth] ready did not produce usable credentials for this turn; continuation abandoned`);
          drop(wait);
          return;
        }
        wait.refreshed = true;
      }
    } catch (error) {
      logger.warn(`[platform-auth] credential refresh after ready failed: ${error instanceof Error ? error.message : String(error)}`);
      drop(wait);
      return;
    }
    if (!current(wait)) { drop(wait); return; }
    // Completion rendering is best effort and at most once per Wait. In
    // particular, retryable dispatch outcomes must not send another ephemeral
    // completion card every five seconds for the rest of the wait window.
    if (!wait.cardRendered) {
      wait.cardRendered = true;
      await wait.completeCard().catch(error => {
        logger.warn(`[platform-auth] completion card not refreshed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (!wait.autoContinue) {
      continued.set(keyOf(wait), now());
      drop(wait);
      return;
    }
    // Mark before the first dispatch attempt. Retries stay on this same Wait;
    // another registration of the triple can never start a second sequence.
    continued.set(keyOf(wait), now());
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
      onDispatch: () => undefined,
    });
    if (RETRYABLE.has(outcome) && current(wait) && now() < wait.until) {
      schedule(wait, CONTINUATION_RETRY_MS);
      return;
    }
    drop(wait);
    logger.info(`[platform-auth] continuation ${wait.ds.session.sessionId.slice(0, 8)} request=${wait.requestId}: ${outcome}`);
  }

  async function tick(wait: Wait): Promise<void> {
    wait.timer = undefined;
    if (!current(wait) || now() >= wait.until) { drop(wait); return; }
    if (wait.ready) { await settleReady(wait); return; }
    const result = await wait.status().catch((error): CredentialRequestStatusResult =>
      ({ ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) }));
    if (!current(wait) || now() >= wait.until) { drop(wait); return; }
    if (!result.ok) {
      if (result.reason === 'not_deployed' || result.reason === 'unbound') { drop(wait); return; }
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
        drop(wait);
        return;
    }
  }

  async function run(wait: Wait): Promise<void> {
    try { await tick(wait); }
    catch (error) {
      drop(wait);
      logger.warn(`[platform-auth] status wait failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    register(input: Omit<Wait, 'until' | 'humanAt' | 'lastInputAt'> & {
      humanAt?: number | undefined;
      lastInputAt?: string | undefined;
    }): boolean {
      // shutdown is terminal for this controller. In particular, a Lark card
      // delivery that resolves after close must not arm a fresh timer.
      if (closed) return false;
      const nowMs = now();
      for (const [key, at] of continued) if (nowMs - at >= CONTINUED_RETENTION_MS) continued.delete(key);
      for (const wait of [...waits.values()]) if (nowMs >= wait.until) drop(wait);
      const wait: Wait = {
        ...input,
        humanAt: input.humanAt ?? input.ds.lastHumanMessageAt,
        lastInputAt: input.lastInputAt ?? input.ds.lastCliInputTurnId,
        until: nowMs + PLATFORM_AUTHORIZATION_WAIT_MS,
      };
      const key = keyOf(wait);
      if (waits.has(key) || continued.has(key)) return true;
      // A newer request for the same blocked turn supersedes older request ids;
      // exact (session, turn, request) duplicates retain their single wait.
      for (const other of [...waits.values()]) {
        if (other.ds.larkAppId === wait.ds.larkAppId && other.ds.session.sessionId === wait.ds.session.sessionId
          && other.turnId === wait.turnId) drop(other);
      }
      if (wait.humanAt !== input.ds.lastHumanMessageAt || wait.lastInputAt !== input.ds.lastCliInputTurnId
        || !wait.isCurrent()) return false;
      waits.set(key, wait);
      schedule(wait, PLATFORM_AUTHORIZATION_POLL_MS[0]);
      return true;
    },
    close(): void {
      closed = true;
      for (const wait of [...waits.values()]) drop(wait);
      waits.clear();
      continued.clear();
    },
    /** @internal test-only: production shutdown is deliberately irreversible. */
    resetForTest(): void {
      for (const wait of [...waits.values()]) drop(wait);
      waits.clear();
      continued.clear();
      closed = false;
    },
    /** @internal test-only */
    size(): number { return waits.size; },
  };
}

export const platformAuthorizationContinuation = createPlatformAuthorizationContinuation();
