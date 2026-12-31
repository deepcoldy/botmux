import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isUnfollowedOpeningRoutePreparing, setOpeningFollowerHandOver, trackOpeningRoute } from '../src/core/opening-route.js';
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

  it('opens a route it held for a follower that never reached the tail', () => {
    const ds = openingSession();
    ds.session.queuedActivationTail = [follower];
    const options = startingOpening(ds);
    ds.session.queuedActivationTail = undefined;
    options.onAdmission!('rejected');
    expect(ds.initialStartPending).toBe(false);
    expect(handOver).not.toHaveBeenCalled();
  });

  it('ignores a duplicate final admission after another opening claims the route', () => {
    const ds = openingSession();
    const options = startingOpening(ds);
    // Even with no follower yet, asynchronous preparation owns the route.
    expect(ds.initialStartPending).toBe(true);
    options.onAdmission!('accepted');
    expect(ds.initialStartPending).toBe(false);

    ds.initialStartPending = true; // another opening claimed the route meanwhile
    options.onAdmission!('accepted');
    expect(ds.initialStartPending).toBe(true);
    expect(handOver).not.toHaveBeenCalled();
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

  it('revokes unfollowed preparation authority when an old session is replaced', () => {
    const ds = openingSession();
    const oldRoute = trackOpeningRoute(ds);
    const options: ForkWorkerOptions = {};
    oldRoute.fork(observed => {
      observed.onAdmission!('deferred');
      return true;
    }, options);
    oldRoute.release();
    expect(isUnfollowedOpeningRoutePreparing(ds)).toBe(true);

    ds.session = { ...ds.session, sessionId: 'sess-replacement' };
    ds.initialStartPending = true;
    options.onAdmission!('accepted');
    expect(ds.initialStartPending).toBe(true);
    expect(isUnfollowedOpeningRoutePreparing(ds)).toBe(false);

    const replacementRoute = trackOpeningRoute(ds);
    expect(() => replacementRoute.fork(() => { throw new Error('replacement pre-accept failure'); }))
      .toThrow('replacement pre-accept failure');
    expect(isUnfollowedOpeningRoutePreparing(ds)).toBe(false);
    expect(ds.initialStartPending).toBe(true);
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
