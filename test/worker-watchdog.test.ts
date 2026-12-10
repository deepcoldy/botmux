import { describe, expect, it } from 'vitest';
import { readWatchdogPolicy, WorkerWatchdogTracking, type WatchdogSample, type WorkerWatchdogEvidence } from '../src/core/worker-watchdog.js';

const policy = readWatchdogPolicy({});
const e: WorkerWatchdogEvidence = {
  cliGeneration: 3, captureRevision: 8, turnId: 'held', started: true, readyAfterStartup: true,
  queueDepth: 1, eligibleAgeMs: 1000, headSequence: 1, queueGate: 'busy',
  turn: 'ended', composer: 'ready', wait: 'clear', cliAlive: true,
  pty: { source: 'pty', epoch: 1, sequence: 4 }, outputSequence: 4, bridgeSequence: 3, capabilityVersion: 1,
};
const b: WorkerWatchdogEvidence = {
  ...e, turn: 'open', composer: 'busy', runnableDeadlinePassed: true,
  api: { source: 'api', epoch: 1, sequence: 2 }, state: { source: 'state', epoch: 1, sequence: 8 },
};

function clock(evidence: WorkerWatchdogEvidence = e) {
  const tracker = new WorkerWatchdogTracking();
  let ms = 0;
  let sequence = 0;
  const at = (stamp: number, next: WorkerWatchdogEvidence = evidence, sample?: Partial<WatchdogSample>, p = policy) => {
    ms = stamp;
    return tracker.record({ sequence: ++sequence, requestedAt: ms, workerGeneration: 2,
      processStart: 'birth', ownsCurrentWorker: true, daemonGate: 'busy', evidence: next, ...sample }, p, ms);
  };
  const through = (end: number, next = evidence) => {
    while (ms + policy.tickMs < end) at(ms + policy.tickMs, next);
    return at(end, next);
  };
  return { at, through };
}

describe('worker watchdog policy', () => {
  it('uses shadow by default, limits timings and refuses invalid enforcement', () => {
    expect(policy).toMatchObject({ mode: 'dry-run', bEnforce: false, invalid: false });
    const invalid = readWatchdogPolicy({ BOTMUX_WORKER_WATCHDOG_MODE: 'enforce', BOTMUX_WORKER_WATCHDOG_TTL_MS: '29999' });
    expect(invalid).toMatchObject({ mode: 'dry-run', invalid: true });
    expect(readWatchdogPolicy({ BOTMUX_WORKER_WATCHDOG_MODE: 'bad' }).invalid).toBe(true);
    expect(readWatchdogPolicy({ BOTMUX_WORKER_WATCHDOG_B_ENFORCE: 'true' }).invalid).toBe(true);
    expect(readWatchdogPolicy({ BOTMUX_WORKER_WATCHDOG_A_MS: '180000', BOTMUX_WORKER_WATCHDOG_B_ENFORCE: '1' }))
      .toMatchObject({ aMs: 180000, bEnforce: true, invalid: false });
  });

  it('recognises the lost end edge only after the qualified A window', () => {
    const c = clock();
    c.at(0);
    expect(c.through(policy.aMs - 1)).toMatchObject({ case: 'A', verdict: 'observing' });
    expect(c.at(policy.aMs)).toMatchObject({ case: 'A', verdict: 'would_term' });
    expect(c.at(policy.aMs + policy.tickMs).verdict).toBe('would_term');
    expect(c.at(policy.aMs + policy.tickMs + 1, e, { daemonGate: 'other' }).verdict).toBe('clear');
  });

  it('keeps a prompt with eviction but no exact terminal in A_suspect', () => {
    const c = clock({ ...e, turn: 'unknown', sawEviction: true });
    c.at(0);
    expect(c.through(policy.aMs)).toMatchObject({ case: 'A_suspect', verdict: 'suspect' });
  });

  it('treats an event break with missing coverage as UNKNOWN, with only manual escalation', () => {
    const c = clock({ ...b, api: undefined, state: undefined, wait: 'unknown' });
    c.at(0);
    expect(c.through(policy.bMs)).toMatchObject({ case: 'UNKNOWN', verdict: 'unknown' });
    expect(c.through(policy.escalateMs)).toMatchObject({ verdict: 'manual_attention' });
  });

  it('has a B window distinct from the incomplete-wait B_suspect window', () => {
    const c = clock(b);
    c.at(0);
    expect(c.through(policy.bMs - 1)).toMatchObject({ case: 'B', verdict: 'observing' });
    expect(c.at(policy.bMs)).toMatchObject({ case: 'B', verdict: 'would_term' });
    expect(c.at(policy.bMs + policy.tickMs).verdict).toBe('would_term');
    const s = clock({ ...b, runnableDeadlinePassed: undefined });
    s.at(0);
    expect(s.through(policy.bMs)).toMatchObject({ case: 'B_suspect', verdict: 'suspect' });
  });

  it('keeps known long tools out of every suspect window, and re-arms after the wait', () => {
    const holding: WorkerWatchdogEvidence = { ...b, wait: 'waiting' };
    const c = clock(holding);
    c.at(0);
    expect(c.through(30 * 60_000)).toMatchObject({ case: 'none', verdict: 'clear', reasonCodes: ['legitimate_wait'] });
    expect(c.through(policy.escalateMs)).toMatchObject({ case: 'none', verdict: 'clear' });
    expect(c.at(policy.escalateMs + policy.tickMs, b)).toMatchObject({ verdict: 'observing', busyAgeMs: 0 });
  });

  it('does not classify inter-turn silence, boot readiness, and lower-priority admissions as busy backlog', () => {
    const c = clock();
    expect(c.at(0, e, { daemonGate: 'other' }).verdict).toBe('clear');
    expect(c.at(90_000, { ...e, readyAfterStartup: false }).verdict).toBe('clear');
    expect(c.at(96_000, { ...e, started: false }).verdict).toBe('clear');
    expect(c.at(policy.escalateMs, { ...e, queueGate: 'other' })).toMatchObject({
      verdict: 'clear', reasonCodes: ['no_eligible_head'],
    });
    expect(c.at(policy.escalateMs + 1, { ...e, queueGate: 'unknown' }).verdict).toBe('unknown');
  });

  it('cannot age a busy-labelled sample without a real queued head', () => {
    const c = clock({ ...e, queueDepth: 0 });
    c.at(0);
    expect(c.through(policy.aMs)).toMatchObject({ verdict: 'clear', reasonCodes: ['no_eligible_head'] });
  });

  it('resets for worker or CLI generation, current turn/capture, and policy changes', () => {
    const c = clock();
    c.at(0);
    c.through(policy.aMs - 1);
    expect(c.at(policy.aMs, e, { workerGeneration: 3 })).toMatchObject({ verdict: 'observing', busyAgeMs: 0 });
    expect(c.at(policy.aMs + 1, { ...e, cliGeneration: 4 }, { workerGeneration: 3 }).busyAgeMs).toBe(0);
    expect(c.at(policy.aMs + 2, { ...e, turnId: 'successor' }).busyAgeMs).toBe(0);
    expect(c.at(policy.aMs + 3, e, { ownsCurrentWorker: false }).verdict).toBe('unknown');
    const d = clock();
    d.at(0); d.through(policy.aMs - 1);
    expect(d.at(policy.aMs, e, undefined, { ...policy, mode: 'enforce' }).verdict).toBe('observing');
  });

  it('will not carry a sample over a gap, clock reversal, bad capture or a stale request', () => {
    const c = clock();
    c.at(0); c.through(policy.aMs - 1);
    expect(c.at(policy.aMs, e, { requestedAt: policy.aMs - policy.ttlMs - 1 }).verdict).toBe('unknown');
    expect(c.at(policy.aMs + 1).verdict).toBe('observing');
    expect(c.at(policy.aMs + 1 + policy.ttlMs + 1).busyAgeMs).toBe(0);
    expect(c.at(policy.aMs + 1).verdict).toBe('unknown');
    expect(c.at(policy.aMs + 2, { ...e, captureRevision: NaN }).verdict).toBe('clear');
    expect(c.at(policy.aMs + 3, e, { evidence: undefined }).verdict).toBe('unknown');
  });

  it('cancels windows on redraw, rotation and state writes; gaps or borrowed cursors do not prove B', () => {
    const c = clock(b);
    c.at(0); c.through(policy.bMs - 1);
    expect(c.at(policy.bMs, { ...b, outputSequence: 5 }).busyAgeMs).toBe(0);
    expect(c.at(policy.bMs + 1, { ...b, state: { source: 'state', epoch: 2, sequence: 0 } }).busyAgeMs).toBe(0);
    expect(c.at(policy.bMs + 2, { ...b, state: undefined }).verdict).toBe('unknown');
    expect(c.at(policy.bMs + 3, { ...b, state: b.api }).verdict).toBe('unknown');
  });

  it('does not use empty/stale composer, missing busy-pattern coverage or a stale ready', () => {
    const c = clock({ ...e, composer: 'unknown', pty: undefined });
    c.at(0);
    expect(c.through(policy.aMs).verdict).toBe('unknown');
    expect(c.at(policy.aMs + 1, { ...e, queueDepth: 0, queueGate: 'other' }).verdict).toBe('clear');
  });
});
