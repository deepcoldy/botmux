import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWorkerWatchdogProbe, startWorkerWatchdogShadow, type WatchdogSubject } from '../src/core/worker-watchdog-shadow.js';
import type { WorkerWatchdogEvidence } from '../src/core/worker-watchdog.js';
import { flushFakeTimers } from './helpers/flush-fake-timers.js';

const observation: WorkerWatchdogEvidence = {
  cliGeneration: 4, captureRevision: 1, turnId: 'private-turn-fixture', started: true, readyAfterStartup: true,
  queueDepth: 1, eligibleAgeMs: 500, headSequence: 1, queueGate: 'busy',
  turn: 'ended', composer: 'ready', wait: 'clear', cliAlive: true,
  pty: { source: 'pty', epoch: 1, sequence: 2 }, outputSequence: 2, bridgeSequence: 1, capabilityVersion: 1,
};

class FakeWorker extends EventEmitter {
  readonly child = this as unknown as ChildProcess;
  killed = false;
  connected = true;
  message?: { type: string; sequence: number };
  responsive = true;
  send = vi.fn((message: { type: string; sequence: number }, done: (error: null) => void) => {
    this.message = message;
    done(null);
    if (this.responsive) this.reply(observation);
    return true;
  });
  reply(evidence: WorkerWatchdogEvidence, sequence = this.message?.sequence) {
    this.emit('message', { type: 'worker_watchdog_sample', sequence, evidence });
  }
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  vi.useRealTimers();
});

describe('fenced read-only worker observation', () => {
  it('accepts only the outstanding IPC sequence, and cleans listeners on abort and timeout', async () => {
    vi.useFakeTimers();
    const f = new FakeWorker();
    f.responsive = false;
    const ctrl = new AbortController();
    const first = readWorkerWatchdogProbe(f.child, 1, ctrl.signal, 100);
    f.reply(observation, 0);
    expect(f.listenerCount('message')).toBe(1);
    f.reply(observation, 1);
    expect(await first).toEqual(observation);
    expect(f.listenerCount('message')).toBe(0);
    const lost = readWorkerWatchdogProbe(f.child, 2, ctrl.signal, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(await lost).toBeUndefined();
    expect(f.listenerCount('exit')).toBe(0);
    const cancelled = readWorkerWatchdogProbe(f.child, 3, ctrl.signal, 100);
    ctrl.abort();
    expect(await cancelled).toBeUndefined();
    expect(f.listenerCount('disconnect')).toBe(0);
  });

  it('stays structurally read-only with enforce configured and logs no raw identity', async () => {
    vi.useFakeTimers();
    const f = new FakeWorker();
    const base = Date.now();
    const subject: WatchdogSubject = { key: 'private-session-fixture', worker: f.child,
      generation: 2, birth: 'private-birth-fixture', capture: { revision: 1, turnId: observation.turnId }, gate: 'busy' };
    const log = vi.fn((_line: string, _attention: boolean) => {});
    const stop = startWorkerWatchdogShadow({ env: () => ({ BOTMUX_WORKER_WATCHDOG_MODE: 'enforce' }),
      current: () => subject, subjects: () => [subject], now: () => Date.now() - base, log });
    cleanups.push(stop);
    for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(30_000);
    expect(f.send.mock.calls.every(([m]) => m.type === 'worker_watchdog_probe')).toBe(true);
    expect(log.mock.calls.filter(([, alert]) => alert)).toHaveLength(1);
    const rows = log.mock.calls.map(([line]) => JSON.parse(line));
    expect(rows.some(x => x.verdict === 'would_term' && x.recoveryOutcome === 'not_connected')).toBe(true);
    expect(log.mock.calls.map(([line]) => line).join('')).not.toContain('private-');
    stop();
    const count = f.send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(f.send).toHaveBeenCalledTimes(count);
  });

  it('does not probe in off and discards an in-flight sample when policy is withdrawn', async () => {
    vi.useFakeTimers();
    const f = new FakeWorker();
    f.responsive = false;
    const base = Date.now();
    let mode = 'off';
    const subject: WatchdogSubject = { key: 'subject', worker: f.child, generation: 2,
      birth: 'fixture', capture: { revision: 1, turnId: observation.turnId }, gate: 'busy' };
    const subjects = vi.fn(() => [subject]);
    const log = vi.fn((_line: string, _attention: boolean) => {});
    cleanups.push(startWorkerWatchdogShadow({ env: () => ({ BOTMUX_WORKER_WATCHDOG_MODE: mode }),
      subjects, current: () => subject, now: () => Date.now() - base, log }));
    await flushFakeTimers(60_000, 1_000);
    expect(subjects).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    mode = 'dry-run';
    await flushFakeTimers(30_000, 1_000);
    expect(f.send).toHaveBeenCalledTimes(1);
    mode = 'off';
    f.reply(observation);
    await flushFakeTimers(60_000, 1_000);
    expect(log).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it('drops snapshots from a replaced worker or a prior captured turn, and does not overlap ticks', async () => {
    vi.useFakeTimers();
    const f = new FakeWorker();
    f.responsive = false;
    const next = new FakeWorker();
    const base = Date.now();
    let subject: WatchdogSubject = { key: 'subject', worker: f.child, generation: 1,
      birth: 'fixture', capture: { revision: 1, turnId: observation.turnId }, gate: 'busy' };
    const log = vi.fn((_line: string, _attention: boolean) => {});
    const stop = startWorkerWatchdogShadow({ env: () => ({}), current: () => subject,
      subjects: () => [subject], now: () => Date.now() - base, log });
    cleanups.push(stop);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.send).toHaveBeenCalledTimes(1);
    subject = { ...subject, worker: next.child, generation: 2, capture: { revision: 2, turnId: 'later' } };
    f.reply(observation);
    // Bun's shim drains one microtask per advance; the probe fan-in then adds
    // another turn before arming the next timer. Use the repo's stepped clock.
    await flushFakeTimers(31_000, 500);
    expect(log.mock.calls.some(([line]) => JSON.parse(line).reasonCodes.includes('not_current'))).toBe(true);
    expect(next.send).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.some(([line]) => JSON.parse(line).reasonCodes.includes('probe_unavailable'))).toBe(true);
    expect(log.mock.calls.every(([line]) => JSON.parse(line).verdict !== 'would_term')).toBe(true);
  });
});
