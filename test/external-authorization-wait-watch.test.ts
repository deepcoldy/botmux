import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';

const continuation = {
  run: vi.fn(),
  matching: vi.fn((_ds: DaemonSession, wait: { turnIds: string[] }) => wait.turnIds),
};

import { createExternalAuthorizationWatch } from '../src/core/external-authorization-wait-watch.js';
import { ExternalAuthorizationWaitStore, type ExternalAuthorizationWait } from '../src/services/external-authorization-wait-store.js';
import { makeExternalAuthorizationState } from './helpers/external-authorization-state.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  continuation.run.mockReset();
  continuation.matching.mockClear();
  while (cleanups.length) await cleanups.pop()!();
});

function ds(sessionId: string): DaemonSession {
  return {
    session: { sessionId, larkAppId: 'cli_app', status: 'active' },
    larkAppId: 'cli_app',
    worker: { killed: false, connected: true },
    workerReady: true,
  } as DaemonSession;
}

function setup(options: { authorized?: () => boolean } = {}) {
  let now = 100_000;
  const backend = makeExternalAuthorizationState(() => now);
  cleanups.push(backend.close);
  const store = new ExternalAuthorizationWaitStore(backend.state, () => now);
  const settled: Array<{ sessionId: string; result: string; turnIds: string[] }> = [];
  const watch = createExternalAuthorizationWatch({
    store,
    isLocal: () => true,
    ownsSession: () => true,
    ensureOwner: async () => true,
    readDone: async () => options.authorized?.() ?? true,
    continueAfter: continuation.run,
    matchingTurns: continuation.matching,
    reattachWorker: async () => {},
    begin: (session, _wait, turnIds) => {
      session.authorizationWaitTurns = new Set(turnIds);
    },
    settle: async (session, _wait, turnIds, result) => {
      settled.push({ sessionId: session.session.sessionId, result, turnIds: [...turnIds] });
    },
    warn: error => { throw error; },
    now: () => now,
    pollMs: 60_000,
  });
  cleanups.push(() => watch.dispose());
  continuation.run.mockImplementation(async (session, _completion, _deps, dispatch) => {
    const turnId = `continuation-${session.session.sessionId}`;
    await dispatch.reserve(turnId);
    dispatch.onDispatch('submitted');
    return 'submitted';
  });
  return { watch, store, settled, advance: (ms: number) => { now += ms; }, now: () => now };
}

async function saved(store: ExternalAuthorizationWaitStore, sessionId: string): Promise<void> {
  await vi.waitFor(async () => { expect(await store.read('cli_app', sessionId)).not.toHaveLength(0); });
}

describe('external authorization wait watcher', () => {
  it('settles multiple sessions for the same actor and merges repeated turns in one session', async () => {
    const h = setup();
    const one = ds('session-one');
    const two = ds('session-two');
    h.watch.register(one, { larkAppId: 'cli_app', openId: 'ou_actor', cardGeneration: 'generation', turnId: 'turn-one', until: h.now() + 60_000 });
    h.watch.register(one, { larkAppId: 'cli_app', openId: 'ou_actor', cardGeneration: 'generation', turnId: 'turn-two', until: h.now() + 60_000 });
    h.watch.register(two, { larkAppId: 'cli_app', openId: 'ou_actor', cardGeneration: 'generation', turnId: 'turn-three', until: h.now() + 60_000 });
    await saved(h.store, 'session-one');
    await saved(h.store, 'session-two');

    await h.watch.tickSession(one);
    await h.watch.tickSession(two);
    expect(continuation.run).toHaveBeenCalledTimes(2);
    expect(h.settled).toEqual([
      { sessionId: 'session-one', result: 'submitted', turnIds: ['turn-one', 'turn-two'] },
      { sessionId: 'session-two', result: 'submitted', turnIds: ['turn-three'] },
    ]);
    expect(await h.store.read('cli_app', 'session-one')).toEqual([]);
    expect(await h.store.read('cli_app', 'session-two')).toEqual([]);
    expect(one.authorizationContinuationUntil).toBeUndefined();
    expect(two.authorizationContinuationUntil).toBeUndefined();
  });

  it('keeps a confirmed wait while the session is busy and expires an unconfirmed wait without dispatch', async () => {
    let authorized = true;
    const h = setup({ authorized: () => authorized });
    const busy = ds('busy');
    continuation.run.mockResolvedValueOnce('turn_in_progress');
    h.watch.register(busy, { larkAppId: 'cli_app', openId: 'ou_actor', cardGeneration: 'generation', turnId: 'turn-one', until: h.now() + 60_000 });
    await saved(h.store, 'busy');
    await h.watch.tickSession(busy);
    expect((await h.store.read('cli_app', 'busy'))[0].confirmed).toBe(true);
    expect(h.settled).toEqual([]);
    expect(busy.authorizationContinuationUntil).toBeGreaterThan(h.now());

    authorized = false;
    const expired = ds('expired');
    h.watch.register(expired, { larkAppId: 'cli_app', openId: 'ou_actor', cardGeneration: 'generation', turnId: 'turn-old', until: h.now() + 1_000 });
    await saved(h.store, 'expired');
    h.advance(1_001);
    await h.watch.tickSession(expired);
    expect(h.settled).toEqual([{ sessionId: 'expired', result: 'expired', turnIds: ['turn-old'] }]);
    expect(continuation.run).toHaveBeenCalledTimes(1);
    expect(expired.authorizationContinuationUntil).toBeUndefined();
  });

  it.each([
    { status: 'reserved' as const, result: 'dispatch_unknown' },
    { status: 'submitted' as const, result: 'submitted' },
  ])('restores a $status reservation as $result without blind resubmission', async ({ status, result }) => {
    const h = setup();
    const session = ds(`restore-${status}`);
    const wait: ExternalAuthorizationWait = {
      ...ExternalAuthorizationWaitStore.newWait('ou_actor', 'generation', 'turn-one', h.now() + 60_000),
      confirmed: true,
      dispatch: { turnId: 'continuation-existing', status },
    };
    await h.store.put('cli_app', session.session.sessionId, wait);
    await h.watch.restore(session);
    await h.watch.tickSession(session);
    expect(continuation.run).not.toHaveBeenCalled();
    expect(h.settled).toEqual([{ sessionId: session.session.sessionId, result, turnIds: ['turn-one'] }]);
    expect(await h.store.read('cli_app', session.session.sessionId)).toEqual([]);
  });

  it('settles an uncertain IPC outcome once instead of retrying it on the next tick', async () => {
    const h = setup();
    continuation.run.mockImplementationOnce(async (_session, _completion, _deps, dispatch) => {
      await dispatch.reserve('continuation-unknown');
      dispatch.onDispatch('dispatch_unknown');
      return 'dispatch_unknown';
    });
    const session = ds('unknown');
    h.watch.register(session, { larkAppId: 'cli_app', openId: 'ou_actor', cardGeneration: 'generation', turnId: 'turn-one', until: h.now() + 60_000 });
    await saved(h.store, 'unknown');
    await h.watch.tickSession(session);
    await h.watch.tickSession(session);
    expect(continuation.run).toHaveBeenCalledTimes(1);
    expect(h.settled).toEqual([{ sessionId: 'unknown', result: 'dispatch_unknown', turnIds: ['turn-one'] }]);
  });
});
