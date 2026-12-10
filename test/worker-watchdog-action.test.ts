import { describe, expect, it, vi } from 'vitest';
import { createWorkerWatchdogActionPort, type WatchdogProposal, type WatchdogTarget } from '../src/core/worker-watchdog-action.js';
import { readWatchdogPolicy, watchdogPolicyKey } from '../src/core/worker-watchdog.js';

function fixture() {
  let now = 0;
  let policy = readWatchdogPolicy({ BOTMUX_WORKER_WATCHDOG_MODE: 'enforce' });
  let afterFence: (() => void) | undefined;
  const target: WatchdogTarget = { sessionKey: 'x', generation: 7, turnKey: 'old', pid: 200, birth: 'known' };
  const term = vi.fn((_signal: 'SIGTERM') => true);
  const live = { target, provenRecovery: true, approvedCohort: true, reconciledCooldown: true, bCapability: true, term };
  const withFence = vi.fn((_: WatchdogProposal, run: (x: typeof live) => boolean) => {
    afterFence?.();
    return run(live);
  });
  const port = createWorkerWatchdogActionPort({ now: () => now, policy: () => policy, withFence });
  const proposal = (variant: 'A' | 'B' = 'A'): WatchdogProposal => ({ ...target, case: variant, policyKey: watchdogPolicyKey(policy) });
  return { port, proposal, live, term, withFence, target, time: (t: number) => { now = t; },
    dry: () => { policy = readWatchdogPolicy({}); },
    enableB: () => { policy = readWatchdogPolicy({ BOTMUX_WORKER_WATCHDOG_MODE: 'enforce', BOTMUX_WORKER_WATCHDOG_B_ENFORCE: '1' }); },
    afterFence: (f: () => void) => { afterFence = f; } };
}

describe('disconnected worker watchdog action port', () => {
  it('never acquires the fence or invokes TERM in dry-run', () => {
    const f = fixture();
    f.dry();
    expect(f.port.request(f.proposal())).toBe(false);
    expect(f.withFence).not.toHaveBeenCalled();
    expect(f.term).not.toHaveBeenCalled();
  });

  it('checks current mode and matching process birth, generation and turn after the lock', () => {
    for (const delta of [{ birth: 'reused' }, { generation: 9 }, { turnKey: 'new' }, { pid: 201 }]) {
      const f = fixture();
      f.live.target = { ...f.target, ...delta };
      expect(f.port.request(f.proposal())).toBe(false);
      expect(f.term).not.toHaveBeenCalled();
    }
    const f = fixture();
    f.afterFence(f.dry);
    expect(f.port.request(f.proposal())).toBe(false);
    expect(f.term).not.toHaveBeenCalled();
  });

  it('never treats B capability, a new daemon boot, or unproven recovery as authority', () => {
    const f = fixture();
    expect(f.port.request(f.proposal('B'))).toBe(false);
    f.enableB();
    f.live.bCapability = false;
    expect(f.port.request(f.proposal('B'))).toBe(false);
    f.live.reconciledCooldown = false;
    expect(f.port.request(f.proposal())).toBe(false);
    f.live.reconciledCooldown = true;
    f.live.provenRecovery = false;
    expect(f.port.request(f.proposal())).toBe(false);
    expect(f.term).not.toHaveBeenCalled();
  });

  it('requires the exact real exit before admitting reconciliation', () => {
    const f = fixture();
    expect(f.port.request(f.proposal())).toBe(true);
    expect(f.term).toHaveBeenCalledTimes(1);
    expect(f.term.mock.calls[0]).toEqual(['SIGTERM']);
    expect(f.port.observeExit({ ...f.target, generation: 22 })).toBe(false);
    expect(f.port.reconcile(f.target, 'resumed_and_reconciled')).toBe(false);
    expect(f.port.observeExit(f.target)).toBe(true);
    expect(f.port.reconcile(f.target, 'resumed_and_reconciled')).toBe(true);
  });

  it('never duplicates a reentrant TERM and reports a missing exit only once', () => {
    const f = fixture();
    f.term.mockImplementation(() => !f.port.request(f.proposal()));
    expect(f.port.request(f.proposal())).toBe(true);
    f.time(59_999);
    expect(f.port.tick()).toBeUndefined();
    f.time(60_000);
    expect(f.port.tick()).toBe('term_unconfirmed');
    expect(f.port.tick()).toBeUndefined();
    f.time(80 * 60_000);
    expect(f.port.request(f.proposal())).toBe(false);
    expect(f.term).toHaveBeenCalledTimes(1);
  });

  it('retains the attempt for an uncertain signal and halts after an uncertain save or ACK', () => {
    const ambiguous = fixture();
    ambiguous.term.mockImplementationOnce(() => { throw new Error('unknown transport'); });
    expect(ambiguous.port.request(ambiguous.proposal())).toBe(false);
    expect(ambiguous.port.request(ambiguous.proposal())).toBe(false);
    expect(ambiguous.term).toHaveBeenCalledTimes(1);
    const f = fixture();
    expect(f.port.request(f.proposal())).toBe(true);
    f.port.observeExit(f.target);
    expect(f.port.reconcile(f.target, 'unconfirmed')).toBe(true);
    f.time(100 * 60_000);
    expect(f.port.request(f.proposal())).toBe(false);
  });

  it('does not re-issue in the cooldown even after a fully reconciled exit', () => {
    const f = fixture();
    expect(f.port.request(f.proposal())).toBe(true);
    f.port.observeExit(f.target);
    f.port.reconcile(f.target, 'resumed_and_reconciled');
    f.time(60 * 60_000 - 1);
    expect(f.port.request(f.proposal())).toBe(false);
    expect(f.term).toHaveBeenCalledTimes(1);
  });
});
