import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFreshBootstrapWindow, type FreshBootstrapOutcome } from '../src/core/fresh-bootstrap-window.js';

const signal = () => new AbortController().signal;
const unknownKey = () => false;

function granted(outcome: FreshBootstrapOutcome) {
  if (outcome.kind !== 'granted') throw new Error(`expected permit, got ${outcome.kind}`);
  return outcome.permit;
}

function child(pid: number) {
  return Object.assign(new EventEmitter(), { pid }) as unknown as ChildProcess;
}

afterEach(() => vi.useRealTimers());

describe('fresh Claude bootstrap window', () => {
  it('advances only after exact native readiness or exit, not deferred admission or a live return', async () => {
    const window = createFreshBootstrapWindow(1);
    const permit = granted(await window.reserve(signal(), () => 1, unknownKey));
    permit.beginLaunch('session-one', vi.fn());
    const proc = child(123);
    permit.attachWorker(proc);
    let started = false;
    const queued = Promise.resolve(window.reserve(signal(), () => 1, unknownKey)).then(value => {
      started = true;
      return value;
    });
    permit.releaseIfUnused();
    permit.releaseUnstarted('no-fork');
    proc.emit('message', { type: 'ready' });
    await Promise.resolve();
    expect(started).toBe(false);
    permit.nativeReady();
    const second = granted(await queued);
    second.beginLaunch('session-two', vi.fn());
    const replacement = child(456);
    second.attachWorker(replacement);
    const third = window.reserve(signal(), () => 1, unknownKey);
    proc.emit('close');
    replacement.emit('exit');
    expect((await third).kind).toBe('granted');
  });

  it('hands off a newly durable same-key attempt while unrelated work stays in FIFO', async () => {
    const window = createFreshBootstrapWindow(1);
    const owner = granted(await window.reserve(signal(), () => 1, unknownKey));
    let durable = false;
    const unrelated = window.reserve(signal(), () => 1, unknownKey);
    const repeat = window.reserve(signal(), () => 1, () => durable);
    durable = true;
    owner.beginLaunch('session-one', vi.fn());
    await expect(repeat).resolves.toEqual({ kind: 'canonical' });
    owner.releaseUnstarted('rejected');
    expect((await unrelated).kind).toBe('granted');
  });

  it('removes a queued cancellation and returns retryable pressure before granting anything', async () => {
    vi.useFakeTimers();
    const window = createFreshBootstrapWindow(1);
    const owner = granted(await window.reserve(signal(), () => 1, unknownKey));
    const cancelled = new AbortController();
    const aborted = window.reserve(cancelled.signal, () => 1, unknownKey);
    const timeout = window.reserve(signal(), () => 1, unknownKey);
    cancelled.abort();
    await expect(aborted).resolves.toEqual({ kind: 'aborted' });
    await vi.advanceTimersByTimeAsync(24_000);
    await expect(timeout).resolves.toEqual({ kind: 'busy' });
    owner.releaseIfUnused();
    expect((await window.reserve(signal(), () => 1, unknownKey)).kind).toBe('granted');
  });

  it('fences a truly deferred launch when its permit expires but never expires a born child', async () => {
    vi.useFakeTimers();
    const window = createFreshBootstrapWindow(1);
    const deferred = granted(await window.reserve(signal(), () => 1, unknownKey));
    const expired = vi.fn();
    deferred.beginLaunch('session-one', expired);
    await vi.advanceTimersByTimeAsync(24_000);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(deferred.canFork()).toBe(false);
    const live = granted(await window.reserve(signal(), () => 1, unknownKey));
    live.beginLaunch('session-two', expired);
    const proc = child(456);
    live.attachWorker(proc);
    await vi.advanceTimersByTimeAsync(24_000);
    expect(expired).toHaveBeenCalledTimes(1);
    const queued = window.reserve(signal(), () => 1, unknownKey);
    expect(queued).toBeInstanceOf(Promise);
    proc.emit('close');
    expect((await queued).kind).toBe('granted');
  });

  it('waits for settlement on the exact ready child and stays recoverable after a storage error', async () => {
    vi.useFakeTimers();
    const window = createFreshBootstrapWindow(1, 'first-turn-settled');
    const owner = granted(await window.reserve(signal(), () => 1, unknownKey));
    const proc = child(123);
    const evidence = vi.fn(() => false);
    owner.beginLaunch('session-one', vi.fn(), evidence);
    owner.attachWorker(proc);
    let started = false;
    const queued = Promise.resolve(window.reserve(signal(), () => 1, unknownKey)).then(value => {
      started = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(evidence).not.toHaveBeenCalled();
    expect(started).toBe(false);

    evidence.mockImplementationOnce(() => { throw new Error('terminal store unavailable'); });
    owner.nativeReady();
    await vi.advanceTimersByTimeAsync(300);
    expect(evidence).toHaveBeenCalledWith(proc);
    expect(started).toBe(false);

    evidence.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(200);
    const next = granted(await queued);
    next.releaseIfUnused();
  });

  it('stops settlement polling after a queued timeout and checks a later waiter', async () => {
    vi.useFakeTimers();
    const window = createFreshBootstrapWindow(1, 'first-turn-settled');
    const owner = granted(await window.reserve(signal(), () => 1, unknownKey));
    const proc = child(123);
    const evidence = vi.fn(() => false);
    owner.beginLaunch('session-one', vi.fn(), evidence);
    owner.attachWorker(proc);
    owner.nativeReady();
    await vi.advanceTimersByTimeAsync(500);
    expect(evidence).not.toHaveBeenCalled();

    const timeout = window.reserve(signal(), () => 1, unknownKey);
    await vi.advanceTimersByTimeAsync(24_000);
    await expect(timeout).resolves.toEqual({ kind: 'busy' });
    expect(evidence).toHaveBeenCalled();
    evidence.mockClear();
    evidence.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(evidence).not.toHaveBeenCalled();

    const later = window.reserve(signal(), () => 1, unknownKey);
    await vi.advanceTimersByTimeAsync(200);
    const next = granted(await later);
    next.releaseIfUnused();
  });

  it('releases an unproven settlement slot only for its exact lost child', async () => {
    vi.useFakeTimers();
    const window = createFreshBootstrapWindow(1, 'first-turn-settled');
    const owner = granted(await window.reserve(signal(), () => 1, unknownKey));
    const proc = child(123);
    owner.beginLaunch('session-one', vi.fn(), () => false);
    owner.attachWorker(proc);
    owner.nativeReady();
    let grantedAfterLoss = false;
    const next = Promise.resolve(window.reserve(signal(), () => 1, unknownKey)).then(outcome => {
      grantedAfterLoss = true;
      return outcome;
    });
    child(123).emit('exit'); // A different process object with a recycled PID.
    await vi.advanceTimersByTimeAsync(300);
    expect(grantedAfterLoss).toBe(false);
    expect(window.reserve(signal(), () => 1, () => true)).toEqual({ kind: 'canonical' });
    proc.emit('close');
    const afterExit = granted(await next);
    afterExit.releaseIfUnused();
  });
});
