import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { TrustedCaller } from '../src/types.js';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  update: vi.fn(),
  prepare: vi.fn(),
  find: vi.fn(),
  caller: vi.fn(),
  remember: vi.fn(),
  loginListeners: [] as Array<(openId: string, tenant: 'dcar' | undefined) => void>,
  notSavedListeners: [] as Array<(openId: string, tenant: 'dcar' | undefined) => void>,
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
vi.mock('../src/services/meego-auth.js', () => ({
  onMeegoLoginCompleted: (listener: (openId: string, tenant: 'dcar' | undefined) => void) => {
    mocks.loginListeners.push(listener);
    return () => undefined;
  },
  onMeegoLoginNotSaved: (listener: (openId: string, tenant: 'dcar' | undefined) => void) => {
    mocks.notSavedListeners.push(listener);
    return () => undefined;
  },
}));

import { markSessionActivity } from '../src/core/session-activity.js';
import {
  MEEGO_AUTHORIZATION_CONTINUATION_MS,
  createMeegoAuthorizationContinuation,
  meegoAuthorizationContinuation,
} from '../src/core/meego-authorization-continuation.js';

const caller: TrustedCaller = {
  senderType: 'user', requestLarkAppId: 'cli_app', requestUserOpenId: 'ou_actor',
};

function session(overrides: Partial<DaemonSession> = {}): DaemonSession {
  const ds = {
    session: {
      sessionId: 'session-1', larkAppId: 'cli_app', status: 'active', rootMessageId: 'om_root',
      replyTargets: { turn_one: { rootMessageId: 'om_root', senderOpenId: 'ou_actor' } },
    },
    larkAppId: 'cli_app', chatId: 'oc_chat', scope: 'thread',
    initConfig: { backendType: 'tmux' },
    worker: { killed: false, connected: true }, workerReady: true,
    lastCliInputTurnId: 'turn_one',
    ...overrides,
  } as DaemonSession;
  mocks.find.mockReturnValue(ds);
  return ds;
}

let clock = 0;
let waits: ReturnType<typeof createMeegoAuthorizationContinuation>;

beforeEach(() => {
  vi.useFakeTimers();
  clock = 1_000_000;
  waits = createMeegoAuthorizationContinuation({ now: () => clock, retryMs: 5_000 });
  mocks.caller.mockReturnValue(caller);
  mocks.send.mockReturnValue(true);
});

afterEach(() => {
  waits.dispose();
  meegoAuthorizationContinuation.dispose();
  vi.useRealTimers();
  for (const mock of [mocks.send, mocks.update, mocks.prepare, mocks.find, mocks.caller, mocks.remember]) mock.mockReset();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('Meego authorization continuation', () => {
  it('continues the blocked turn of a CLI session once the person completes Meego login', async () => {
    const ds = session();
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one' });
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(1);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
    const [target, payload, turnId, options] = mocks.send.mock.calls[0];
    expect(target).toBe(ds);
    expect(payload.content).toContain('[BOTMUX_MEEGO_AUTHORIZATION_COMPLETED]');
    expect(turnId).toMatch(/^bmx-authorized-[0-9a-f-]{36}:turn_one$/);
    expect(options).toMatchObject({ atMostOnce: true, trustedCaller: caller });
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(0);
  });

  it('settles the wait with a host-failure prompt instead of a success retry', async () => {
    const ds = session();
    waits.register(ds, { openId: 'ou_actor', tenant: 'dcar', turnId: 'turn_one' });
    expect(waits.loginNotSaved('ou_actor', 'dcar')).toBe(1);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
    const content = mocks.send.mock.calls[0][1].content;
    expect(content).toContain('[BOTMUX_MEEGO_AUTHORIZATION_NOT_SAVED]');
    expect(content).toContain('/login meego dcar');
    expect(content).not.toContain('[BOTMUX_MEEGO_AUTHORIZATION_COMPLETED]');
    expect(waits.loginCompleted('ou_actor', 'dcar')).toBe(0);
  });

  it('reconciles a not-saved event that landed before the wait was registered', async () => {
    const ds = session();
    const since = clock - 1;
    expect(waits.loginNotSaved('ou_actor', undefined)).toBe(0);
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one', since, channel: 'meego-login-event' });
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][1].content).toContain('[BOTMUX_MEEGO_AUTHORIZATION_NOT_SAVED]');
  });

  it('does not mistake a strictly prior same-millisecond failure for this request', async () => {
    const ds = session();
    const since = clock;
    expect(waits.loginNotSaved('ou_actor', undefined)).toBe(0);
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one', since, channel: 'meego-login-event' });
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('uses an entry event baseline to accept a later event in the same millisecond', async () => {
    const ds = session();
    const eventBaseline = waits.eventBaseline('ou_actor', undefined, ds.larkAppId);
    expect(waits.loginNotSaved('ou_actor', undefined)).toBe(0);
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one', since: clock, eventBaseline, channel: 'meego-login-event' });
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][1].content).toContain('[BOTMUX_MEEGO_AUTHORIZATION_NOT_SAVED]');
  });

  it('lets a later authorized event win over an earlier failure in the same millisecond', async () => {
    const ds = session();
    const eventBaseline = waits.eventBaseline('ou_actor', undefined, ds.larkAppId);
    expect(waits.loginNotSaved('ou_actor', undefined)).toBe(0);
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(0);
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one', since: clock, eventBaseline, channel: 'meego-login-event' });
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][1].content).toContain('[BOTMUX_MEEGO_AUTHORIZATION_COMPLETED]');
    expect(mocks.send.mock.calls[0][1].content).not.toContain('[BOTMUX_MEEGO_AUTHORIZATION_NOT_SAVED]');
  });

  it('ignores a login of another person or another tenant', async () => {
    waits.register(session(), { openId: 'ou_actor', turnId: 'turn_one' });
    expect(waits.loginCompleted('ou_other', undefined)).toBe(0);
    expect(waits.loginCompleted('ou_actor', 'dcar')).toBe(0);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('matches the tenant the link was sent for', async () => {
    waits.register(session(), { openId: 'ou_actor', tenant: 'dcar', turnId: 'turn_one' });
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(0);
    expect(waits.loginCompleted('ou_actor', 'dcar')).toBe(1);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('does nothing once the wait expired', async () => {
    waits.register(session(), { openId: 'ou_actor', turnId: 'turn_one' });
    clock += MEEGO_AUTHORIZATION_CONTINUATION_MS;
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(0);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('gives up when the session received anything after the blocked turn', async () => {
    const ds = session();
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one' });
    ds.lastCliInputTurnId = 'turn_two';
    waits.loginCompleted('ou_actor', undefined);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();

    const queued = session({ pendingFollowUpTurnIds: ['turn_two'] } as Partial<DaemonSession>);
    waits.register(queued, { openId: 'ou_actor', turnId: 'turn_one' });
    waits.loginCompleted('ou_actor', undefined);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('gives up when the person sent a message that has not reached the CLI yet', async () => {
    const ds = session();
    markSessionActivity(ds, clock, { human: true });
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one' });
    markSessionActivity(ds, clock + 1, { human: true });
    waits.loginCompleted('ou_actor', undefined);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('asking again within the same turn keeps an authorization already under way', async () => {
    const ds = session({ activeInteractiveTurn: { turnId: 'turn_one', caller } } as Partial<DaemonSession>);
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one' });
    waits.loginCompleted('ou_actor', undefined);
    await settle();
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one' });
    ds.activeInteractiveTurn = undefined;
    clock += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('a newer blocked turn of the same person replaces the older one', async () => {
    const ds = session();
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one' });
    ds.lastCliInputTurnId = 'turn_two';
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_two' });
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(1);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][2]).toMatch(/:turn_two$/);
  });

  it('waits for a running turn to finish and then continues exactly once', async () => {
    const ds = session({ activeInteractiveTurn: { turnId: 'turn_one', caller } } as Partial<DaemonSession>);
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one' });
    waits.loginCompleted('ou_actor', undefined);
    await settle();
    clock += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.send).not.toHaveBeenCalled();
    ds.activeInteractiveTurn = undefined;
    clock += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.send).toHaveBeenCalledOnce();
    waits.loginCompleted('ou_actor', undefined);
    clock += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('stops retrying a busy session at the deadline', async () => {
    const ds = session({ activeInteractiveTurn: { turnId: 'turn_one', caller } } as Partial<DaemonSession>);
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one' });
    waits.loginCompleted('ou_actor', undefined);
    await settle();
    clock += MEEGO_AUTHORIZATION_CONTINUATION_MS;
    await vi.advanceTimersByTimeAsync(MEEGO_AUTHORIZATION_CONTINUATION_MS);
    ds.activeInteractiveTurn = undefined;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('continues when the person allows this bot to use their shared login', async () => {
    waits.register(session(), { openId: 'ou_actor', turnId: 'turn_one' });
    expect(waits.consentGranted('cli_other', 'ou_actor')).toBe(0);
    expect(waits.consentGranted('cli_app', 'ou_actor')).toBe(1);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('a login event and a consent click for the same authorization continue once', async () => {
    waits.register(session(), { openId: 'ou_actor', turnId: 'turn_one' });
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(1);
    expect(waits.consentGranted('cli_app', 'ou_actor')).toBe(0);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('the shared instance follows Meego login completion events', async () => {
    meegoAuthorizationContinuation.register(session(), { openId: 'ou_actor', turnId: 'turn_one' });
    for (const listener of mocks.loginListeners) listener('ou_actor', undefined);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('reconciles a login completion that arrived inside the request window before registration', async () => {
    const ds = session();
    // The completion event fires while the auth request/delivery await is in
    // flight, when no wait exists yet (R2 P2-1).
    waits.loginCompleted('ou_actor', undefined);
    const armed = waits.register(ds, {
      openId: 'ou_actor', turnId: 'turn_one', since: clock - 1, channel: 'meego-login-event',
    });
    expect(armed).toBe(true);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.send.mock.calls[0][2]).toMatch(/^bmx-authorized-[0-9a-f-]{36}:turn_one$/);
  });

  it('does not reconcile a completion older than the request window, but a later event still resumes', async () => {
    const ds = session();
    clock -= 10_000;
    waits.loginCompleted('ou_actor', undefined); // watermark far before the request start
    clock += 10_000;
    const armed = waits.register(ds, {
      openId: 'ou_actor', turnId: 'turn_one', since: clock - 1, channel: 'meego-login-event',
    });
    expect(armed).toBe(true);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
    waits.loginCompleted('ou_actor', undefined);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('freezes the caller human baseline: a same-turn steer during the request window prevents arming', async () => {
    const ds = session();
    markSessionActivity(ds, clock, { human: true }); // human clock at request entry
    const baseline = ds.lastHumanMessageAt;
    markSessionActivity(ds, clock + 1, { human: true }); // steer consumed inside the auth await
    const armed = waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one', humanAt: baseline });
    expect(armed).toBe(false);
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(0);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('a consent-channel wait does not reconcile an early login completion; the consent click resumes', async () => {
    const ds = session();
    waits.loginCompleted('ou_actor', undefined); // login already complete while the consent offer is in flight
    const armed = waits.register(ds, {
      openId: 'ou_actor', turnId: 'turn_one', since: clock - 1, channel: 'shared-consent-click',
    });
    expect(armed).toBe(true);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(waits.consentGranted('cli_app', 'ou_actor')).toBe(1);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('reconciles a consent grant that arrived inside the request window before registration', async () => {
    const ds = session();
    waits.consentGranted('cli_app', 'ou_actor'); // very fast card click during the offer await
    const armed = waits.register(ds, {
      openId: 'ou_actor', turnId: 'turn_one', since: clock - 1, channel: 'shared-consent-click',
    });
    expect(armed).toBe(true);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('a consent-channel wait is not resumed by a later login completion; the consent click still resumes (R3 P2-1)', async () => {
    const ds = session();
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one', channel: 'shared-consent-click' });
    // An already-ready Meego login can emit another completion on a later request.
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(0);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(waits.consentGranted('cli_app', 'ou_actor')).toBe(1);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('a login-channel wait is not resumed by a bare consent grant; the login event still resumes (R3 P2-1)', async () => {
    const ds = session();
    waits.register(ds, { openId: 'ou_actor', turnId: 'turn_one', channel: 'meego-login-event' });
    // An old still-valid shared-login consent card click must not trigger the link route.
    expect(waits.consentGranted('cli_app', 'ou_actor')).toBe(0);
    await settle();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(waits.loginCompleted('ou_actor', undefined)).toBe(1);
    await settle();
    expect(mocks.send).toHaveBeenCalledOnce();
  });
});
