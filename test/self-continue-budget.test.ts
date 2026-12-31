import { describe, expect, it } from 'vitest';
import type { TrustedCaller } from '../src/types.js';
import { activeSessionKey, sessionKey, type DaemonSession } from '../src/core/types.js';
import {
  admitSelfContinue,
  admitSelfContinueTurn,
  assertSelfContinueTurnCurrent,
  normalizeSelfContinueKey,
  resolveSelfContinueDeliveryTarget,
  SelfContinueAdmissionController,
  SELF_CONTINUE_MAX_PER_WINDOW,
  SELF_CONTINUE_WINDOW_MS,
} from '../src/core/self-continue-budget.js';

const OWNER: TrustedCaller = {
  requestUserOpenId: 'ou_owner',
  requestUserUnionId: 'on_owner',
  requestLarkAppId: 'app',
  senderType: 'user',
  verifiedEmail: 'owner@example.test',
};

function makeDs(options: {
  scope?: 'thread' | 'chat';
  chatId?: string;
  rootMessageId?: string;
  runtimeRoutingAnchor?: string;
  sessionExtra?: Record<string, unknown>;
} = {}): DaemonSession {
  const scope = options.scope ?? 'thread';
  const chatId = options.chatId ?? 'oc_group';
  const rootMessageId = Object.prototype.hasOwnProperty.call(options, 'rootMessageId')
    ? options.rootMessageId
    : scope === 'thread' ? 'om_root' : chatId;
  return {
    session: {
      sessionId: 'session-a', chatId, chatType: 'group', scope,
      rootMessageId, status: 'active', ...options.sessionExtra,
    },
    larkAppId: 'app', chatId, chatType: 'group', scope,
    runtimeRoutingAnchor: options.runtimeRoutingAnchor,
  } as unknown as DaemonSession;
}

function makeTurnDs(caller: TrustedCaller = OWNER): DaemonSession {
  const ds = makeDs();
  ds.managedTurnOrigin = { capability: 'cap-a', turnId: 'turn-a', dispatchAttempt: 2 } as DaemonSession['managedTurnOrigin'];
  ds.activeInteractiveTurn = { turnId: 'turn-a', caller: structuredClone(caller) };
  return ds;
}

function delivered(sessionId = 'session-a') {
  return { sessionId, created: false };
}

describe('self-continue sliding budget', () => {
  it('opens with one timestamp and admits exactly the configured maximum', () => {
    const t0 = 1_000_000;
    let budget = admitSelfContinue(undefined, t0);
    expect(budget).toEqual({ ok: true, budget: { admittedAt: [t0] } });
    for (let i = 1; i < SELF_CONTINUE_MAX_PER_WINDOW; i += 1) {
      const next = admitSelfContinue(budget.ok ? budget.budget : undefined, t0 + i);
      expect(next.ok).toBe(true);
      if (next.ok) budget = next;
    }
    const refused = admitSelfContinue(budget.ok ? budget.budget : undefined, t0 + 2);
    expect(refused).toEqual({ ok: false, retryAfterMs: SELF_CONTINUE_WINDOW_MS - 2 });
  });

  it('expires each admission independently instead of resetting a fixed-window counter', () => {
    const t0 = 1_000_000;
    const end = t0 + SELF_CONTINUE_WINDOW_MS;
    const first = admitSelfContinue(undefined, t0);
    if (!first.ok) throw new Error('setup admission failed');
    const second = admitSelfContinue(first.budget, end - 2);
    if (!second.ok) throw new Error('setup admission failed');
    const third = admitSelfContinue(second.budget, end - 1);
    if (!third.ok) throw new Error('setup admission failed');

    const atBoundary = admitSelfContinue(third.budget, end);
    expect(atBoundary.ok).toBe(true);
    expect(atBoundary.ok && atBoundary.budget.admittedAt).toEqual([end - 2, end - 1, end]);
    // 固定窗口实现会在边界清零并继续放行；滑动窗口必须等最老一条逐个过期。
    expect(admitSelfContinue(atBoundary.ok ? atBoundary.budget : undefined, end + 1))
      .toEqual({ ok: false, retryAfterMs: SELF_CONTINUE_WINDOW_MS - 3 });
    const nextAt = end + SELF_CONTINUE_WINDOW_MS - 2;
    const next = admitSelfContinue(atBoundary.ok ? atBoundary.budget : undefined, nextAt);
    expect(next.ok).toBe(true);
    expect(next.ok && next.budget.admittedAt).toEqual([end - 1, end, nextAt]);
  });

  it('drops non-finite and fully expired timestamps rather than locking the session out', () => {
    const now = SELF_CONTINUE_WINDOW_MS + 10;
    expect(admitSelfContinue({ admittedAt: [Number.NaN, Number.POSITIVE_INFINITY, 1] }, now))
      .toEqual({ ok: true, budget: { admittedAt: [now] } });
  });
});

describe('self-continue idempotency key', () => {
  it('accepts safe keys verbatim', () => {
    expect(normalizeSelfContinueKey('release-27:continue')).toBe('release-27:continue');
    expect(normalizeSelfContinueKey('  abc123  ')).toBe('abc123');
  });

  it('rejects empty, over-long, and unsafe keys', () => {
    expect(normalizeSelfContinueKey('')).toBeUndefined();
    expect(normalizeSelfContinueKey('has space')).toBeUndefined();
    expect(normalizeSelfContinueKey('x'.repeat(97))).toBeUndefined();
    expect(normalizeSelfContinueKey(undefined)).toBeUndefined();
    expect(normalizeSelfContinueKey(42)).toBeUndefined();
  });
});

describe('self-continue delivery target', () => {
  it('keeps ordinary thread, chat and p2p sessions on their visible active-session anchor', () => {
    expect(resolveSelfContinueDeliveryTarget(makeDs())).toEqual({ ok: true, chatId: 'oc_group', threadRootId: 'om_root' });
    expect(resolveSelfContinueDeliveryTarget(makeDs({ scope: 'chat' }))).toEqual({ ok: true, chatId: 'oc_group' });
    const p2p = makeDs({ scope: 'chat', chatId: 'oc_p2p', rootMessageId: 'oc_p2p' });
    p2p.chatType = 'p2p';
    p2p.session.chatType = 'p2p';
    expect(resolveSelfContinueDeliveryTarget(p2p)).toEqual({ ok: true, chatId: 'oc_p2p' });
  });

  it.each(['unrestricted', 'guarded', 'read-only'] as const)('keeps the visible anchor of a session in the %s lane', readOnlySessionLane => {
    const ds = makeDs({ sessionExtra: { readOnlySessionLane } });
    expect(activeSessionKey(ds)).not.toBe(sessionKey('om_root', 'app'));
    expect(resolveSelfContinueDeliveryTarget(ds)).toEqual({ ok: true, chatId: 'oc_group', threadRootId: 'om_root' });
  });

  it('fails closed for principal-lane and deferred-schedule runtime anchors', () => {
    const lane = makeDs({
      scope: 'chat', runtimeRoutingAnchor: 'principal-lane:lane-b',
      sessionExtra: { principalLane: { routingAnchor: 'principal-lane:lane-b' } },
    });
    expect(activeSessionKey(lane)).toBe(sessionKey('principal-lane:lane-b', 'app'));
    expect(resolveSelfContinueDeliveryTarget(lane)).toEqual({ ok: false, error: 'unsupported_session_anchor' });

    const deferred = makeDs({ scope: 'chat', sessionExtra: { deferredScheduleRun: { routingAnchor: 'schedule-run:virtual' } } });
    expect(activeSessionKey(deferred)).toBe(sessionKey('schedule-run:virtual', 'app'));
    expect(resolveSelfContinueDeliveryTarget(deferred)).toEqual({ ok: false, error: 'unsupported_session_anchor' });
  });

  it.each(['doc:comment-thread', 'http_async_request', 'http_wait_request', 'headless_session'])(
    'rejects synthetic chat address %s without creating a fallback session',
    chatId => {
      expect(resolveSelfContinueDeliveryTarget(makeDs({ scope: 'chat', chatId, rootMessageId: chatId })))
        .toEqual({ ok: false, error: 'unsupported_session_anchor' });
    },
  );

  it('rejects adopt sessions instead of driving them through the ordinary CLI/fork protocol', () => {
    const ds = makeDs({ sessionExtra: { adoptedFrom: { source: 'tmux', tmuxTarget: '0:1.0' } } });
    ds.adoptedFrom = { source: 'tmux', tmuxTarget: '0:1.0' } as DaemonSession['adoptedFrom'];
    expect(resolveSelfContinueDeliveryTarget(ds)).toEqual({ ok: false, error: 'unsupported_session_anchor' });
  });

  it.each(['om_', 'oc_group', 'not-an-om-id', 'om_' + 'x'.repeat(129), undefined])(
    'rejects malformed thread root %s instead of falling back to chatId',
    rootMessageId => {
      expect(resolveSelfContinueDeliveryTarget(makeDs({ rootMessageId })))
        .toEqual({ ok: false, error: 'invalid_thread_root' });
    },
  );

  it('rejects any other runtime/visible registry-key mismatch', () => {
    const ds = makeDs({ runtimeRoutingAnchor: 'runtime-other' });
    expect(resolveSelfContinueDeliveryTarget(ds)).toEqual({ ok: false, error: 'unsupported_session_anchor' });
  });
});

describe('self-continue exact turn and caller admission', () => {
  const body = { originTurnId: 'turn-a', originDispatchAttempt: 2 };

  it('admits only the exact live turn and preserves the complete direct-human caller', () => {
    const admission = admitSelfContinueTurn(makeTurnDs(), body);
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(admission.snapshot).toMatchObject({
      sessionId: 'session-a', turnId: 'turn-a', dispatchAttempt: 2, capability: 'cap-a', caller: OWNER,
    });
    expect(admission.snapshot.caller).not.toBe(OWNER);
    expect(admission.snapshot.caller.verifiedEmail).toBe(OWNER.verifiedEmail);
  });

  it.each([
    ['stale turn', { originTurnId: 'turn-old', originDispatchAttempt: 2 }],
    ['missing attempt', { originTurnId: 'turn-a' }],
    ['wrong attempt', { originTurnId: 'turn-a', originDispatchAttempt: 1 }],
    ['malformed attempt', { originTurnId: 'turn-a', originDispatchAttempt: '2' }],
  ])('rejects %s on every authentication path', (_name, request) => {
    expect(admitSelfContinueTurn(makeTurnDs(), request)).toEqual({ ok: false, error: 'active_turn_required' });
  });

  it('requires activeInteractiveTurn to belong to the same live turn', () => {
    const ds = makeTurnDs();
    ds.activeInteractiveTurn!.turnId = 'turn-other';
    expect(admitSelfContinueTurn(ds, body)).toEqual({ ok: false, error: 'active_turn_required' });
    const closed = makeTurnDs();
    closed.session.status = 'closed';
    expect(admitSelfContinueTurn(closed, body)).toEqual({ ok: false, error: 'active_turn_required' });
  });

  it.each([
    ['bot', { senderType: 'bot' }],
    ['schedule', { source: 'schedule_creator', taskId: 'task-a' }],
    ['failed recovery', { source: 'failed_turn_recovery' }],
  ])('does not relabel a %s caller as direct human', (_name, override) => {
    const caller = { ...OWNER, ...override } as TrustedCaller;
    expect(admitSelfContinueTurn(makeTurnDs(caller), body)).toEqual({ ok: false, error: 'direct_human_turn_required' });
  });

  it('rejects a caller from another app or a task-continuation principal', () => {
    expect(admitSelfContinueTurn(makeTurnDs({ ...OWNER, requestLarkAppId: 'other' }), body))
      .toEqual({ ok: false, error: 'direct_human_turn_required' });
    expect(admitSelfContinueTurn(makeTurnDs({
      ...OWNER,
      taskContinuation: { appId: 'app', openId: 'ou_owner', sourceSessionId: 'source', sourceTurnId: 'turn-source' },
    }), body)).toEqual({ ok: false, error: 'direct_human_turn_required' });
  });
});

describe('self-continue send-boundary revalidation', () => {
  it('accepts the same registered ds and unchanged origin', () => {
    const ds = makeTurnDs();
    const admission = admitSelfContinueTurn(ds, { originTurnId: 'turn-a', originDispatchAttempt: 2 });
    if (!admission.ok) throw new Error('setup admission failed');
    const active = new Map([[activeSessionKey(ds), ds]]);
    expect(() => assertSelfContinueTurnCurrent(ds, active, admission.snapshot)).not.toThrow();
  });

  it.each([
    ['registry replacement', (ds: DaemonSession, active: Map<string, DaemonSession>) => {
      active.set(activeSessionKey(ds), { ...ds } as DaemonSession);
    }],
    ['session close', (ds: DaemonSession) => { ds.session.status = 'closed'; }],
    ['origin rotation', (ds: DaemonSession) => { ds.managedTurnOrigin!.turnId = 'turn-b'; }],
    ['attempt rotation', (ds: DaemonSession) => { ds.managedTurnOrigin!.dispatchAttempt = 3; }],
    ['capability rotation', (ds: DaemonSession) => { ds.managedTurnOrigin!.capability = 'cap-b'; }],
    ['caller replacement', (ds: DaemonSession) => { ds.activeInteractiveTurn!.caller = { ...OWNER, requestUserOpenId: 'ou_other' }; }],
  ])('rejects %s after an asynchronous admission gap', (_name, mutate) => {
    const ds = makeTurnDs();
    const admission = admitSelfContinueTurn(ds, { originTurnId: 'turn-a', originDispatchAttempt: 2 });
    if (!admission.ok) throw new Error('setup admission failed');
    const active = new Map([[activeSessionKey(ds), ds]]);
    mutate(ds, active);
    const candidate = active.get(activeSessionKey(ds)) ?? ds;
    expect(() => assertSelfContinueTurnCurrent(candidate, active, admission.snapshot)).toThrow('self_continue_origin_changed');
  });
});

describe('self-continue keyed coordinator', () => {
  it('coalesces concurrent calls and replays success without delivering or charging budget again', async () => {
    const controller = new SelfContinueAdmissionController();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const deliver = async (_turnId: string) => { calls += 1; await gate; return delivered(); };
    const request = {
      sessionId: 'session-a', idempotencyKey: 'release-27', freshTurnId: 'self:fresh', now: 1_000,
    };

    const first = controller.admit({ ...request, deliver });
    await Promise.resolve();
    const concurrent = controller.admit({ ...request, deliver: async () => { throw new Error('duplicate delivery'); } });
    await Promise.resolve();
    expect(calls).toBe(1);
    release();
    const [a, b] = await Promise.all([first, concurrent]);
    expect(a).toMatchObject({ ok: true, replayed: false, delivered: { turnId: 'self:release-27' } });
    expect(b).toEqual({ ...a, replayed: true });

    const replay = await controller.admit({ ...request, deliver: async () => { throw new Error('duplicate replay'); } });
    expect(replay).toEqual({ ...a, replayed: true });
    expect(calls).toBe(1);

    // K 的并发/回放均未消耗预算；剩余两个独立名额后，第四个独立请求才拒绝。
    for (const key of ['other-a', 'other-b']) {
      const result = await controller.admit({ ...request, idempotencyKey: key, deliver: async () => delivered() });
      expect(result.ok).toBe(true);
    }
    const exhausted = await controller.admit({ ...request, idempotencyKey: 'other-c', deliver: async () => delivered() });
    expect(exhausted).toEqual({ ok: false, retryAfterMs: SELF_CONTINUE_WINDOW_MS });
    const replayWhileFull = await controller.admit({ ...request, deliver: async () => { throw new Error('duplicate while full'); } });
    expect(replayWhileFull).toEqual({ ...a, replayed: true });
  });

  it('does not evict another session\'s successful key when a new request is over budget', async () => {
    const controller = new SelfContinueAdmissionController({ maxTrackedKeys: 2 });
    let victimDeliveries = 0;
    await controller.admit({
      sessionId: 'victim', idempotencyKey: 'victim-key', freshTurnId: 'self:victim', now: 1_000,
      deliver: async () => { victimDeliveries += 1; return delivered('victim'); },
    });
    await controller.admit({
      sessionId: 'filler', idempotencyKey: 'filler-key', freshTurnId: 'self:filler', now: 1_000,
      deliver: async () => delivered('filler'),
    });
    for (let i = 0; i < SELF_CONTINUE_MAX_PER_WINDOW; i += 1) {
      await controller.admit({ sessionId: 'full', freshTurnId: `self:full-${i}`, now: 1_000, deliver: async () => delivered('full') });
    }

    const refused = await controller.admit({
      sessionId: 'full', idempotencyKey: 'over-budget', freshTurnId: 'self:over', now: 1_001,
      deliver: async () => delivered('full'),
    });
    expect(refused).toEqual({ ok: false, retryAfterMs: SELF_CONTINUE_WINDOW_MS - 1 });
    const replay = await controller.admit({
      sessionId: 'victim', idempotencyKey: 'victim-key', freshTurnId: 'self:victim-new', now: 1_001,
      deliver: async () => { victimDeliveries += 1; return delivered('victim'); },
    });
    expect(replay).toMatchObject({ ok: true, replayed: true });
    expect(victimDeliveries).toBe(1);
  });

  it('starts successful replay retention at actual completion after a long delivery', async () => {
    let now = 1_000;
    const controller = new SelfContinueAdmissionController({ now: () => now });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const request = { sessionId: 'session-a', idempotencyKey: 'long-delivery', freshTurnId: 'self:long' };
    const first = controller.admit({
      ...request, now,
      deliver: async () => { calls += 1; await gate; return delivered(); },
    });
    await Promise.resolve();
    now += SELF_CONTINUE_WINDOW_MS + 1;
    release();
    expect((await first).ok).toBe(true);

    const replay = await controller.admit({
      ...request, now,
      deliver: async () => { calls += 1; return delivered(); },
    });
    expect(replay).toMatchObject({ ok: true, replayed: true });
    expect(calls).toBe(1);
  });

  it('rejects a new key at pending capacity without charging budget, then admits after completion', async () => {
    const controller = new SelfContinueAdmissionController({ maxTrackedKeys: 1 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = controller.admit({
      sessionId: 'session-a', idempotencyKey: 'key-a', freshTurnId: 'self:fresh-a', now: 1_000,
      deliver: async () => { await gate; return delivered(); },
    });
    await Promise.resolve();
    let secondDelivery = false;
    await expect(controller.admit({
      sessionId: 'session-b', idempotencyKey: 'key-b', freshTurnId: 'self:fresh-b', now: 1_001,
      deliver: async () => { secondDelivery = true; return delivered('session-b'); },
    })).rejects.toThrow('self_continue_key_capacity');
    expect(secondDelivery).toBe(false);

    release();
    expect((await first).ok).toBe(true);
    const second = await controller.admit({
      sessionId: 'session-b', idempotencyKey: 'key-b', freshTurnId: 'self:fresh-b', now: 1_002,
      deliver: async () => { secondDelivery = true; return delivered('session-b'); },
    });
    expect(second).toMatchObject({ ok: true, replayed: false });
    expect(secondDelivery).toBe(true);
  });

  it('evicts state for sessions that disappeared before their next admission', async () => {
    const alive = new Set(['session-a']);
    const controller = new SelfContinueAdmissionController({ isSessionActive: sessionId => alive.has(sessionId) });
    await controller.admit({ sessionId: 'session-a', freshTurnId: 'self:a0', now: 1_000, deliver: async () => delivered() });
    alive.delete('session-a');
    await controller.admit({ sessionId: 'session-b', freshTurnId: 'self:b0', now: 1_001, deliver: async () => delivered('session-b') });

    alive.add('session-a');
    // A 的旧预算已随消失清理；重新出现后应拥有完整新窗口，而不是继承旧计数。
    for (let i = 0; i < SELF_CONTINUE_MAX_PER_WINDOW; i += 1) {
      const result = await controller.admit({ sessionId: 'session-a', freshTurnId: `self:a${i + 1}`, now: 1_002, deliver: async () => delivered() });
      expect(result.ok).toBe(true);
    }
  });
});
