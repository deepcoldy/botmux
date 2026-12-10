import { watchdogPolicyKey, type WatchdogPolicy } from './worker-watchdog.js';

/** A future recovery owner must supply an exact-process signal handle and a live fence.
 * No daemon or watchdog observer constructs this port in Phase 2. */
export interface WatchdogTarget {
  sessionKey: string;
  generation: number;
  turnKey: string;
  pid: number;
  birth: string;
}

export interface WatchdogProposal extends WatchdogTarget {
  policyKey: string;
  case: 'A' | 'B';
}

type Attempt = {
  target: WatchdogTarget;
  issuedAt: number;
  exit: 'waiting' | 'confirmed' | 'unconfirmed' | 'reported';
};

export interface WatchdogActionDeps {
  now(): number;
  policy(): WatchdogPolicy;
  /** Re-read exact ownership, queue/turn eligibility, and proof after obtaining the lifecycle fence.
   * The callback and signal must be synchronous while that fence is held. */
  withFence(proposal: WatchdogProposal, run: (current: {
    target: WatchdogTarget;
    provenRecovery: boolean;
    approvedCohort: boolean;
    reconciledCooldown: boolean;
    bCapability: boolean;
    term(signal: 'SIGTERM'): boolean;
  }) => boolean): boolean;
}

const TERM_CONFIRM_MS = 60_000;
const COOLDOWN_MS = 60 * 60_000;

function sameTarget(a: WatchdogTarget, b: WatchdogTarget): boolean {
  return a.sessionKey === b.sessionKey && a.generation === b.generation
    && a.turnKey === b.turnKey && a.pid === b.pid && a.birth === b.birth;
}

export function createWorkerWatchdogActionPort(deps: WatchdogActionDeps) {
  let attempt: Attempt | undefined;
  let paused = false;
  const recent = new Map<string, number>();
  function expireExitWindow(a: Attempt): boolean {
    const elapsed = deps.now() - a.issuedAt;
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < TERM_CONFIRM_MS) return false;
    // The exit callback may run before the timeout tick. Latch the refusal
    // here so delayed reporting or a regressed clock cannot reopen it.
    a.exit = 'unconfirmed';
    paused = true;
    return true;
  }
  const permits = (p: WatchdogPolicy, q: WatchdogProposal): boolean =>
    p.mode === 'enforce' && !p.invalid && watchdogPolicyKey(p) === q.policyKey
    && (q.case === 'A' || p.bEnforce);
  return {
    request(p: WatchdogProposal): boolean {
      if (!permits(deps.policy(), p) || paused || attempt || !Number.isSafeInteger(p.pid) || p.pid <= 1
        || !p.birth || !p.turnKey || !p.sessionKey || !Number.isSafeInteger(p.generation) || p.generation < 0) return false;
      return deps.withFence(p, live => {
        if (!permits(deps.policy(), p) || paused || attempt || !sameTarget(live.target, p)
          || live.provenRecovery !== true || live.approvedCohort !== true || live.reconciledCooldown !== true
          || (p.case === 'B' && live.bCapability !== true)) return false;
        const now = deps.now();
        if (!Number.isFinite(now)) return false;
        for (const [key, at] of recent) if (now - at >= COOLDOWN_MS) recent.delete(key);
        if (recent.has(p.sessionKey)) {
          paused = true;
          return false;
        }
        // Claim before invoking the signaller, including reentrant requests.
        attempt = { target: { ...p }, issuedAt: now, exit: 'waiting' };
        recent.set(p.sessionKey, now);
        try {
          if (live.term('SIGTERM')) return true;
        } catch { /* Unknown delivery is never retry authority. */ }
        paused = true;
        return false;
      });
    },
    observeExit(target: WatchdogTarget): boolean {
      // Called only from the exact ChildProcess's real exit event, never from .killed.
      if (attempt?.exit !== 'waiting' || !sameTarget(attempt.target, target) || expireExitWindow(attempt)) return false;
      attempt.exit = 'confirmed';
      return true;
    },
    reconcile(target: WatchdogTarget, outcome: 'resumed_and_reconciled' | 'unconfirmed'): boolean {
      if (attempt?.exit !== 'confirmed' || !sameTarget(attempt.target, target)) return false;
      attempt = undefined;
      if (outcome !== 'resumed_and_reconciled') paused = true;
      return true;
    },
    tick(): 'term_unconfirmed' | undefined {
      if (!attempt) return;
      if (attempt.exit === 'waiting') expireExitWindow(attempt);
      if (attempt.exit !== 'unconfirmed') return;
      attempt.exit = 'reported';
      return 'term_unconfirmed';
    },
  };
}
