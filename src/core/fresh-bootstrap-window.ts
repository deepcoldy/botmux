import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { logger } from '../utils/logger.js';

const queueWaitMs = 24_000;
const deferredForkWaitMs = 24_000;
const settlementPollMs = 100;
const maxQueued = 16;
const maxQueuedBytes = 4 * 1024 ** 2;

type ReleaseAt = 'prompt-ready' | 'first-turn-settled';
type ReleaseReason = ReleaseAt | 'unused' | 'rejected' | 'no-fork' | 'deferred-expired' | 'worker-exit';
type Phase = 'queued' | 'granted' | 'forked' | 'released';
type CheckFirstTurnSettlement = (worker: ChildProcess) => boolean;
export type FreshBootstrapOutcome =
  | { kind: 'granted'; permit: FreshBootstrapPermit }
  | { kind: 'canonical' | 'aborted' | 'busy' };

export interface FreshBootstrapPermit {
  beginLaunch(sessionId: string, onDeferredExpiry: () => void, firstTurnSettled?: CheckFirstTurnSettlement): void;
  canFork(): boolean;
  attachWorker(worker: ChildProcess): void;
  releaseIfUnused(): void;
  releaseUnstarted(reason: 'rejected' | 'no-fork'): void;
  nativeReady(): void;
}

type Waiter = {
  ticketId: string;
  bytes: number;
  signal: AbortSignal;
  onAbort: () => void;
  timer: ReturnType<typeof setTimeout>;
  canUseCanonicalPath: () => boolean;
  resolve: (outcome: FreshBootstrapOutcome) => void;
};

export function configuredFreshBootstrapLimit(): number | undefined {
  if (process.platform !== 'linux' || process.env.BOTMUX_FENCED_RUN !== '1') return;
  const setting = process.env.BOTMUX_EXPERIMENT_CLAUDE_FRESH_BOOTSTRAP_LIMIT;
  return setting !== undefined && /^[0-7]$/.test(setting) ? Number(setting) : undefined;
}

export function configuredFreshBootstrapRelease(): ReleaseAt {
  return process.platform === 'linux' && process.env.BOTMUX_FENCED_RUN === '1'
    && process.env.BOTMUX_EXPERIMENT_CLAUDE_FRESH_BOOTSTRAP_RELEASE === 'first-turn-settled'
      ? 'first-turn-settled' : 'prompt-ready';
}

export function createFreshBootstrapWindow(limit: number, releaseAt: ReleaseAt = 'prompt-ready') {
  const queue: Waiter[] = [];
  const settlementChecks = new Set<() => void>();
  let active = 0;
  let queuedBytes = 0;
  let settlementTimer: ReturnType<typeof setTimeout> | undefined;

  function trace(ticketId: string, phase: Phase, sessionId?: string, workerPid?: number, reason?: ReleaseReason): void {
    logger.info(`[claude-fresh-bootstrap] ${JSON.stringify({
      phase, ticketId, limit, releaseAt, monotonicMs: performance.now(), sessionId, workerPid, reason,
    })}`);
  }

  function updateSettlementPoll(): void {
    if (queue.length === 0 || settlementChecks.size === 0) {
      clearTimeout(settlementTimer);
      settlementTimer = undefined;
      return;
    }
    if (settlementTimer) return;
    settlementTimer = setTimeout(() => {
      settlementTimer = undefined;
      for (const check of settlementChecks) {
        if (queue.length === 0) break;
        check();
      }
      updateSettlementPoll();
    }, settlementPollMs);
    settlementTimer.unref?.();
  }

  function grant(ticketId: string): FreshBootstrapOutcome {
    active++;
    trace(ticketId, 'granted');
    let sessionId: string | undefined;
    let worker: ChildProcess | undefined;
    let released = false;
    let launchDeadline: ReturnType<typeof setTimeout> | undefined;
    let checkFirstTurnSettlement: CheckFirstTurnSettlement | undefined;

    function workerExited() { release('worker-exit'); }
    function checkSettlement() {
      if (!worker || !checkFirstTurnSettlement) return;
      let settled = false;
      try { settled = checkFirstTurnSettlement(worker); } catch { /* An unreadable terminal is still unproven. */ }
      if (settled) release('first-turn-settled');
    }
    function release(reason: ReleaseReason) {
      if (released) return;
      released = true;
      clearTimeout(launchDeadline);
      worker?.off('exit', workerExited);
      worker?.off('close', workerExited);
      settlementChecks.delete(checkSettlement);
      trace(ticketId, 'released', sessionId, worker?.pid, reason);
      active--;
      advance();
    }

    return { kind: 'granted', permit: {
      beginLaunch(id, onDeferredExpiry, firstTurnSettled) {
        sessionId = id;
        checkFirstTurnSettlement = firstTurnSettled;
        launchDeadline = setTimeout(() => {
          // A deferred callback can no longer fork after this permit closes.
          // A real worker cancels the timer and has its own exact exit witness.
          release('deferred-expired');
          onDeferredExpiry();
        }, deferredForkWaitMs);
        launchDeadline.unref?.();
        advance(); // The current key now has a durable attempt; queued repeats can use it.
      },
      canFork: () => !released && worker === undefined,
      attachWorker(child) {
        worker = child;
        clearTimeout(launchDeadline);
        if (child.pid !== undefined) trace(ticketId, 'forked', sessionId, child.pid);
        child.once('exit', workerExited);
        child.once('close', workerExited);
      },
      releaseIfUnused() { if (sessionId === undefined) release('unused'); },
      releaseUnstarted(reason) { if (worker === undefined) release(reason); },
      nativeReady() {
        if (!worker || released) return;
        if (releaseAt === 'prompt-ready') {
          release('prompt-ready');
          return;
        }
        settlementChecks.add(checkSettlement);
        updateSettlementPoll();
      },
    } };
  }

  function settle(waiter: Waiter, result: FreshBootstrapOutcome): void {
    const index = queue.indexOf(waiter);
    if (index === -1) return;
    queue.splice(index, 1);
    queuedBytes -= waiter.bytes;
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(result);
  }

  function advance(): void {
    for (const waiter of [...queue]) {
      if (waiter.signal.aborted) settle(waiter, { kind: 'aborted' });
      else if (waiter.canUseCanonicalPath()) settle(waiter, { kind: 'canonical' });
    }
    while (active < limit && queue.length > 0) {
      const waiter = queue[0];
      settle(waiter, grant(waiter.ticketId));
    }
    updateSettlementPoll();
  }

  return {
    reserve(signal: AbortSignal, bytes: () => number, canUseCanonicalPath: () => boolean): FreshBootstrapOutcome | Promise<FreshBootstrapOutcome> {
      if (signal.aborted) return { kind: 'aborted' };
      if (canUseCanonicalPath()) return { kind: 'canonical' };
      const ticketId = randomUUID();
      if (queue.length === 0 && active < limit) return grant(ticketId);
      const size = bytes();
      if (queue.length >= maxQueued || size > maxQueuedBytes - queuedBytes) return { kind: 'busy' };
      return new Promise(resolve => {
        const waiter: Waiter = {
          ticketId, bytes: size, signal, canUseCanonicalPath, resolve,
          onAbort() { settle(waiter, { kind: 'aborted' }); advance(); },
          timer: setTimeout(() => {
            settle(waiter, { kind: canUseCanonicalPath() ? 'canonical' : 'busy' });
            advance();
          }, queueWaitMs),
        };
        waiter.timer.unref?.();
        signal.addEventListener('abort', waiter.onAbort, { once: true });
        queue.push(waiter);
        queuedBytes += size;
        trace(ticketId, 'queued');
        updateSettlementPoll();
      });
    },
  };
}
