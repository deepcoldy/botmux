import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { TrustedCaller } from '../src/types.js';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  update: vi.fn(),
  prepare: vi.fn(),
  find: vi.fn(),
  caller: vi.fn(),
  remember: vi.fn(),
}));
vi.mock('../src/core/worker-pool.js', () => ({
  sendWorkerInput: mocks.send,
  findActiveBySessionId: mocks.find,
  prepareFailedTurnRecoveryIdentity: mocks.prepare,
  externalAuthorizationScheduledTurnCaller: vi.fn(),
  isSessionTransferring: () => false,
}));
vi.mock('../src/services/session-store.js', () => ({ updateSession: mocks.update }));
vi.mock('../src/core/session-manager.js', () => ({ rememberLastCliInput: mocks.remember }));
vi.mock('../src/core/failed-turn-recovery.js', () => ({ failedTurnCaller: mocks.caller }));
vi.mock('../src/core/bot-turn-mutation-gate.js', () => ({
  withBotTurnMutation: async (_app: string, work: () => Promise<unknown>) => work(),
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ resolvedAllowedUsers: [], resolvedBlockedUsers: [] }),
}));

import { continueAfterExternalAuthorization } from '../src/core/external-authorization-continuation.js';

const caller: TrustedCaller = {
  senderType: 'user', requestLarkAppId: 'cli_app', requestUserOpenId: 'ou_actor',
};

function session(): DaemonSession {
  const ds = {
    session: {
      sessionId: 'session', larkAppId: 'cli_app', status: 'active', rootMessageId: 'om_root',
      replyTargets: { turn_one: { rootMessageId: 'om_root', senderOpenId: 'ou_actor' } },
    },
    larkAppId: 'cli_app', chatId: 'oc_chat', scope: 'thread',
    initConfig: { backendType: 'remote-runner' },
    worker: { killed: false, connected: true }, workerReady: true,
  } as DaemonSession;
  mocks.find.mockReturnValue(ds);
  return ds;
}

afterEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

function dispatch() {
  return {
    fence: vi.fn(() => undefined),
    reserve: vi.fn(async () => true),
    onDispatch: vi.fn(),
  };
}

describe('external authorization continuation submission', () => {
  it('persists preparation, reserves the exact wait, and submits one at-most-once turn', async () => {
    const ds = session();
    mocks.caller.mockReturnValue(caller);
    mocks.send.mockReturnValue(true);
    const d = dispatch();
    const outcome = await continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, undefined, d);
    expect(outcome).toBe('submitted');
    expect(mocks.update).toHaveBeenCalled();
    expect(d.reserve).toHaveBeenCalledOnce();
    expect(d.onDispatch).toHaveBeenCalledWith('submitted');
    expect(mocks.send).toHaveBeenCalledOnce();
    const [target, , turnId, options] = mocks.send.mock.calls[0];
    expect(target).toBe(ds);
    expect(options).toMatchObject({ atMostOnce: true, trustedCaller: caller });
    expect(ds.authorizationContinuation).toEqual({ turnId, admittedTurnId: 'turn_one' });
    expect(mocks.remember).toHaveBeenCalledWith(ds, expect.any(String), expect.any(Object), turnId);
  });

  it('does not roll back or automatically retry an IPC throw whose acceptance is unknown', async () => {
    const ds = session();
    mocks.caller.mockReturnValue(caller);
    mocks.send.mockImplementation(() => { throw new Error('IPC outcome unknown'); });
    const d = dispatch();
    expect(await continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, undefined, d)).toBe('dispatch_unknown');
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(d.onDispatch).toHaveBeenCalledWith('dispatch_unknown');
    expect(ds.authorizationContinuation?.admittedTurnId).toBe('turn_one');
  });

  it('rolls back an explicit pre-acceptance rejection but never calls the submitted hook', async () => {
    const ds = session();
    mocks.caller.mockReturnValue(caller);
    mocks.send.mockReturnValue(false);
    const d = dispatch();
    expect(await continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, undefined, d)).toBe('retry_unsubmitted');
    expect(d.onDispatch).not.toHaveBeenCalled();
    expect(ds.authorizationContinuation).toBeUndefined();
    expect(ds.activeInteractiveTurn).toBeUndefined();
  });

  it('never touches Worker IPC when the durable reservation is lost', async () => {
    const ds = session();
    mocks.caller.mockReturnValue(caller);
    const d = dispatch();
    d.reserve.mockResolvedValue(false);
    expect(await continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, undefined, d)).toBe('wait_superseded');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('rechecks caller permission after an asynchronous reservation before IPC', async () => {
    const ds = session();
    let allowed = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const deps = {
      callerOf: () => caller,
      mayTalk: () => allowed,
      transferring: () => false,
    };
    const d = dispatch();
    d.reserve.mockImplementation(async () => { await gate; return true; });
    mocks.send.mockReturnValue(true);
    const pending = continueAfterExternalAuthorization(ds, {
      turnId: 'turn_one', wait: { openId: 'ou_actor', turnIds: ['turn_one'] },
    }, deps, d);
    await vi.waitFor(() => expect(d.reserve).toHaveBeenCalledOnce());
    allowed = false;
    release();
    expect(await pending).toBe('caller_not_allowed');
    expect(mocks.send).not.toHaveBeenCalled();
    expect(d.onDispatch).not.toHaveBeenCalled();
    expect(ds.authorizationContinuation).toBeUndefined();
  });
});
