import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasOnlyInFlightOpeningAdmission, releaseFailedOpeningOnInput, setOpeningFollowerHandOver, trackOpeningRoute } from '../src/core/opening-route.js';
import type { DaemonSession } from '../src/core/types.js';
import type { ForkWorkerOptions } from '../src/core/worker-pool.js';

const follower = { id: 'f1', order: 1, turnId: 'om_f1', userPrompt: 'hi', cliInput: { content: 'hi' }, enqueuedAt: 1 };

function openingSession(): DaemonSession {
  return {
    initialStartPending: true,
    session: { sessionId: 'sess-route', status: 'active' },
  } as unknown as DaemonSession;
}

describe('trackOpeningRoute', () => {
  const handOver = vi.fn();
  beforeEach(() => { handOver.mockReset(); setOpeningFollowerHandOver(handOver); });
  afterEach(() => { setOpeningFollowerHandOver(() => {}); });

  /** An opening `forkWorker` returned true for before it started: put off with
   *  a `deferred` report, or silent while it is still being prepared. */
  function startingOpening(ds: DaemonSession, report: 'deferred' | 'silent' = 'deferred') {
    const route = trackOpeningRoute(ds);
    const options: ForkWorkerOptions = {};
    route.fork(observed => {
      if (report === 'deferred') observed.onAdmission!('deferred');
      return true;
    }, options);
    route.release();
    return options;
  }

  it('distinguishes a lone in-flight admission from pre-fork and follower route ownership', () => {
    const ds = openingSession();
    const route = trackOpeningRoute(ds);
    expect(hasOnlyInFlightOpeningAdmission(ds)).toBe(false);
    const options: ForkWorkerOptions = {};
    route.fork(observed => {
      observed.onAdmission!('deferred');
      return true;
    }, options);
    expect(hasOnlyInFlightOpeningAdmission(ds)).toBe(false);
    route.release();
    expect(hasOnlyInFlightOpeningAdmission(ds)).toBe(true);
    options.onAdmission!('accepted');
    expect(hasOnlyInFlightOpeningAdmission(ds)).toBe(false);

    const followerDs = openingSession();
    followerDs.session.queuedActivationTail = [follower];
    startingOpening(followerDs);
    expect(hasOnlyInFlightOpeningAdmission(followerDs)).toBe(false);

    const tokenedDs = openingSession();
    tokenedDs.session.queuedActivationPending = true;
    startingOpening(tokenedDs);
    expect(hasOnlyInFlightOpeningAdmission(tokenedDs)).toBe(false);
  });

  it('keeps a tokened head in charge of the route until its own ACK', () => {
    const ds = openingSession();
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationTail = [follower];
    trackOpeningRoute(ds).release();
    expect(ds.initialStartPending).toBe(true);
    expect(handOver).not.toHaveBeenCalled();
  });

  it.each([
    ['deferred', 'accepted'], ['deferred', 'rejected'], ['silent', 'accepted'], ['silent', 'rejected'],
  ] as const)('hands followers over once when a %s start ends %s', (report, outcome) => {
    const ds = openingSession();
    ds.session.queuedActivationTail = [follower];
    const options = startingOpening(ds, report);
    expect(ds.initialStartPending).toBe(true);
    options.onAdmission!('deferred');
    expect(handOver).not.toHaveBeenCalled();
    options.onAdmission!(outcome);
    options.onAdmission!(outcome);
    expect(handOver).toHaveBeenCalledTimes(1);
  });

  it.each(['accepted', 'refused', 'threw'])('hands followers over at once when the start is final: %s', outcome => {
    const ds = openingSession();
    ds.session.queuedActivationTail = [follower];
    const route = trackOpeningRoute(ds);
    const fork = () => route.fork(options => {
      if (outcome === 'threw') {
        options.onAdmission!('deferred');
        throw new Error('spawn failed');
      }
      if (outcome === 'accepted') options.onAdmission!('accepted');
      return outcome === 'accepted';
    });
    if (outcome === 'threw') expect(fork).toThrow('spawn failed');
    else expect(fork()).toBe(outcome === 'accepted');
    route.release();
    expect(handOver).toHaveBeenCalledTimes(1);
  });

  it('leaves a pre-fork interruption and any later reservation alone', () => {
    const ds = openingSession();
    ds.pendingPrompt = 'original';
    const first = trackOpeningRoute(ds);
    first.failFork(true);
    releaseFailedOpeningOnInput(ds);
    expect(ds.initialStartPending).toBe(true);
    expect(ds.pendingPrompt).toBe('original');
    expect(() => first.fork(() => { throw new Error('spawn failed'); })).toThrow();
    first.failFork();
    const current = startingOpening(ds);
    releaseFailedOpeningOnInput(ds);
    expect(ds.initialStartPending).toBe(true);
    expect(ds.pendingPrompt).toBe('original');
    current.onAdmission!('accepted');
    expect(ds.initialStartPending).toBe(false);
  });

  it('commits, defers, or restores a failed opening at the replacement admission boundary', () => {
    const ds = openingSession();
    ds.pendingPrompt = 'original';
    ds.pendingCodexAppText = 'original-app';
    ds.scheduledStagedInput = { content: 'original-structured' } as any;
    const route = trackOpeningRoute(ds);
    expect(() => route.fork(() => { throw new Error('spawn failed'); })).toThrow('spawn failed');
    route.failFork();

    const returned = releaseFailedOpeningOnInput(ds)!;
    expect(ds.pendingPrompt).toBeUndefined();
    returned.settle();
    expect(ds.pendingPrompt).toBe('original');
    expect(ds.pendingCodexAppText).toBe('original-app');
    expect(ds.scheduledStagedInput).toEqual({ content: 'original-structured' });
    expect(ds.initialStartPending).toBe(true);

    const deferred = releaseFailedOpeningOnInput(ds)!;
    deferred.defer();
    deferred.settle();
    expect(ds.pendingPrompt).toBeUndefined();
    deferred.rollback();
    expect(ds.pendingPrompt).toBe('original');

    const committed = releaseFailedOpeningOnInput(ds)!;
    committed.commit();
    committed.rollback();
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.scheduledStagedInput).toBeUndefined();
  });

  it('does not restore an opening over another overlapping admitted replacement', () => {
    const ds = openingSession();
    ds.pendingPrompt = 'original';
    ds.scheduledStagedInput = { content: 'original-structured' } as any;
    const route = trackOpeningRoute(ds);
    expect(() => route.fork(() => { throw new Error('spawn failed'); })).toThrow('spawn failed');
    route.failFork();

    const first = releaseFailedOpeningOnInput(ds)!;
    const second = releaseFailedOpeningOnInput(ds)!;
    first.settle();
    expect(ds.pendingPrompt).toBeUndefined();
    second.settle();
    expect(ds.pendingPrompt).toBe('original');
    expect(ds.scheduledStagedInput).toEqual({ content: 'original-structured' });

    const failed = releaseFailedOpeningOnInput(ds)!;
    const admitted = releaseFailedOpeningOnInput(ds)!;
    failed.settle();
    admitted.commit();
    failed.rollback();
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.scheduledStagedInput).toBeUndefined();
  });

  it('keeps a tokened head in charge on synchronous failure', () => {
    const ds = openingSession();
    const route = trackOpeningRoute(ds);
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationTail = [follower];
    expect(() => route.fork(() => { throw new Error('spawn failed'); })).toThrow();
    route.failFork(true);
    expect(ds.initialStartPending).toBe(true);
    expect(handOver).not.toHaveBeenCalled();
  });

  it('opens a route it held for a follower that never reached the tail', () => {
    const ds = openingSession();
    ds.session.queuedActivationTail = [follower];
    const options = startingOpening(ds);
    ds.session.queuedActivationTail = undefined;
    options.onAdmission!('rejected');
    expect(ds.initialStartPending).toBe(false);
    expect(handOver).not.toHaveBeenCalled();
  });

  it('ignores an old admission after another opening claimed the same session', () => {
    const ds = openingSession();
    const previous = startingOpening(ds);
    expect(ds.initialStartPending).toBe(true);
    const current = startingOpening(ds, 'silent');
    previous.onAdmission!('accepted');
    expect(ds.initialStartPending).toBe(true);
    ds.session.queuedActivationTail = [follower];
    expect(handOver).not.toHaveBeenCalled();
    current.onAdmission!('accepted');
    expect(handOver).toHaveBeenCalledTimes(1);
  });

  it('ignores a deferred start that ends after the session was closed or replaced', () => {
    const closed = openingSession();
    closed.session.queuedActivationTail = [follower];
    const closedOptions = startingOpening(closed);
    closed.session.status = 'closed';
    closedOptions.onAdmission!('accepted');

    const replaced = openingSession();
    replaced.session.queuedActivationTail = [follower];
    const replacedOptions = startingOpening(replaced);
    replaced.session = { ...replaced.session, sessionId: 'sess-next' };
    replacedOptions.onAdmission!('accepted');
    expect(handOver).not.toHaveBeenCalled();
  });

  it('keeps reporting to an admission callback the caller installed', () => {
    const onAdmission = vi.fn();
    trackOpeningRoute(openingSession()).fork(options => {
      options.onAdmission!('accepted');
      return true;
    }, { onAdmission });
    expect(onAdmission).toHaveBeenCalledWith('accepted');
  });
});
