import { once } from 'node:events';
import { platform } from 'node:process';
import { describe, expect, it } from 'vitest';
import { createWorkerWatchdogActionPort, type WatchdogProposal } from '../src/core/worker-watchdog-action.js';
import { readWatchdogPolicy, watchdogPolicyKey } from '../src/core/worker-watchdog.js';
import { spawnTsEval } from './helpers/ts-runner.js';

// Signal only this test's own child. This exercises the action port's clock
// and exit boundary, not production signalling or replay authority.
async function withNativeExit(opts: {
  exitAt: number;
  tickAt?: number;
  reconcileAt?: number;
  wrongGeneration?: true;
}) {
  const child = spawnTsEval(`
    process.on('disconnect', () => process.exit(1));
    process.on('SIGTERM', () => process.send('term_received'));
    process.on('message', msg => { if (msg === 'finish') process.exit(0); });
    process.send('listening');
  `, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const joined = once(child, 'exit');
  const nextMessage = () => Promise.race([
    once(child, 'message').then(([value]: unknown[]) => value),
    joined.then(() => { throw new Error('fixture exited before messaging'); }),
  ]);
  // Bound the fixture's lifetime independently of the watchdog clock.
  const cleanupTimer = setTimeout(() => { if (child.connected) child.disconnect(); }, 4_000);
  try {
    expect(await nextMessage()).toBe('listening');
    const policy = readWatchdogPolicy({ BOTMUX_WORKER_WATCHDOG_MODE: 'enforce' });
    const proposal: WatchdogProposal = { sessionKey: 'fixture', generation: 7, turnKey: 'turn',
      pid: child.pid!, birth: 'owned-fixture', case: 'A', policyKey: watchdogPolicyKey(policy) };
    let now = 1_000;
    const start = now;
    let attempts = 0;
    const port = createWorkerWatchdogActionPort({
      now: () => now,
      policy: () => policy,
      withFence: (_, run) => run({ target: proposal, provenRecovery: true, approvedCohort: true,
        reconciledCooldown: true, bCapability: false,
        term: signal => { attempts++; return child.kill(signal); } }),
    });
    const termReceived = nextMessage();
    expect(port.request(proposal)).toBe(true);
    expect(await termReceived).toBe('term_received');
    expect(child.exitCode).toBeNull();
    expect(port.reconcile(proposal, 'resumed_and_reconciled')).toBe(false);
    now = start + (opts.tickAt ?? opts.exitAt);
    const before = opts.tickAt === undefined ? undefined : port.tick();
    const outcome = new Promise<boolean>(resolve => {
      child.once('exit', () => resolve(port.observeExit(opts.wrongGeneration
        ? { ...proposal, generation: proposal.generation + 1 } : proposal)));
    });
    now = start + opts.exitAt;
    child.send('finish');
    expect(await joined).toEqual([0, null]);
    const observed = await outcome;
    now = start + (opts.reconcileAt ?? opts.exitAt);
    const reconciled = port.reconcile(proposal, 'resumed_and_reconciled');
    const after = port.tick();
    return { observed, reconciled, before, after, again: port.tick(), attempts };
  } finally {
    clearTimeout(cleanupTimer);
    if (child.connected) child.disconnect();
    await joined;
  }
}

describe.skipIf(platform === 'win32')('watchdog action exit deadline with a real ChildProcess', () => {
  it('admits a timely exit even when reconciliation happens later', async () => {
    expect(await withNativeExit({ exitAt: 59_999, tickAt: 59_999, reconcileAt: 60_001 })).toEqual({
      observed: true, reconciled: true, before: undefined, after: undefined, again: undefined, attempts: 1,
    });
  });

  it('rejects the deadline boundary even before any timeout tick', async () => {
    expect(await withNativeExit({ exitAt: 60_000 })).toEqual({
      observed: false, reconciled: false, before: undefined, after: 'term_unconfirmed', again: undefined, attempts: 1,
    });
  });

  it('never lets a late exit reopen a reported timeout', async () => {
    expect(await withNativeExit({ exitAt: 60_001, tickAt: 60_000 })).toEqual({
      observed: false, reconciled: false, before: 'term_unconfirmed', after: undefined, again: undefined, attempts: 1,
    });
  });

  it('retains a reported timeout even if the supplied clock regresses', async () => {
    expect(await withNativeExit({ exitAt: 59_999, tickAt: 60_000 })).toEqual({
      observed: false, reconciled: false, before: 'term_unconfirmed', after: undefined, again: undefined, attempts: 1,
    });
  });

  it('latches a late exit before the first timeout report, even if the clock regresses', async () => {
    expect(await withNativeExit({ exitAt: 60_000, reconcileAt: 59_999 })).toEqual({
      observed: false, reconciled: false, before: undefined, after: 'term_unconfirmed', again: undefined, attempts: 1,
    });
  });

  it('fails closed when the supplied clock precedes signal issuance', async () => {
    expect(await withNativeExit({ exitAt: -1 })).toEqual({
      observed: false, reconciled: false, before: undefined, after: 'term_unconfirmed', again: undefined, attempts: 1,
    });
  });

  it('rejects an early exit carrying the wrong worker generation', async () => {
    expect(await withNativeExit({ exitAt: 59_999, wrongGeneration: true })).toEqual({
      observed: false, reconciled: false, before: undefined, after: undefined, again: undefined, attempts: 1,
    });
  });
});
