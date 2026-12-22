import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlatformAuthorizationContinuation } from '../src/core/platform-authorization-continuation.js';
import type { CredentialRequestStatusResult } from '../src/platform/credential-request-client.js';

const ready = (): CredentialRequestStatusResult => ({ ok: true, requestId: 'cr_1', status: 'ready', expiresAt: 2_000_000 });
const pending = (): CredentialRequestStatusResult => ({ ok: true, requestId: 'cr_1', status: 'pending', expiresAt: 2_000_000 });

describe('platform authorization continuation', () => {
  let controller: ReturnType<typeof createPlatformAuthorizationContinuation>;
  let continueAfter: ReturnType<typeof vi.fn>;
  let ds: any;
  let refresh: ReturnType<typeof vi.fn>;
  let completeCard: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    continueAfter = vi.fn(async () => 'submitted');
    controller = createPlatformAuthorizationContinuation({ continueAfter: continueAfter as any });
    ds = {
      larkAppId: 'cli_bot', session: { sessionId: 'sess_1', status: 'active' },
      lastHumanMessageAt: 90_000, lastCliInputTurnId: 'om_turn',
    };
    refresh = vi.fn(async () => true);
    completeCard = vi.fn(async () => undefined);
  });

  afterEach(() => {
    controller.close();
    vi.useRealTimers();
  });

  function registration(status: () => Promise<CredentialRequestStatusResult>, more: Record<string, unknown> = {}) {
    return {
      ds, openId: 'ou_alice', turnId: 'om_turn', requestId: 'cr_1',
      isCurrent: () => true, status, refresh, completeCard, autoContinue: true,
      ...more,
    } as any;
  }

  function register(status: () => Promise<CredentialRequestStatusResult>, more: Record<string, unknown> = {}) {
    return controller.register(registration(status, more));
  }

  it('polls 2s, then 3s, then 5s; ready refreshes and continues exactly once', async () => {
    const observedAt: number[] = [];
    const status = vi.fn(async () => {
      observedAt.push(Date.now());
      return observedAt.length < 3 ? pending() : ready();
    });
    expect(register(status)).toBe(true);
    expect(register(status)).toBe(true); // same triple shares the active wait
    await vi.advanceTimersByTimeAsync(2_000);
    expect(observedAt).toEqual([102_000]);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(observedAt).toEqual([102_000, 105_000]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(observedAt).toEqual([102_000, 105_000, 110_000]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledOnce();
    expect(controller.size()).toBe(0);

    // A late duplicate delivery after cleanup cannot create another sequence.
    expect(register(status)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status).toHaveBeenCalledTimes(3);
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps a wider wait on the same turn (deferStart=%s)', async deferStart => {
    const wide = vi.fn().mockResolvedValueOnce(pending()).mockResolvedValue(ready());
    const narrow = vi.fn(async () => ready());
    const first = registration(wide, { tools: ['lark-cli', 'bytedcli'], deferStart });
    const next = registration(narrow, { requestId: 'cr_lark', tools: ['lark-cli'], preserveWiderWait: true });
    expect(controller.register(first)).toBe(true);
    expect(controller.register(next)).toBe(false);
    if (deferStart) {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(wide).not.toHaveBeenCalled();
      expect(controller.registrationCurrent(first)).toBe(true);
      expect(controller.start(first)).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).not.toHaveBeenCalled();
    expect(narrow).not.toHaveBeenCalled();
    expect(controller.size()).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(wide).toHaveBeenCalledTimes(2);
    expect(continueAfter).toHaveBeenCalledOnce();
    expect(controller.size()).toBe(0);
    // 被拒的窄请求没有终止记录，宽请求完成后仍可重新注册。
    expect(controller.register(next)).toBe(true);
  });

  it('keeps the attended fence when a manual duplicate starts first', async () => {
    let current = true;
    const status = vi.fn(async () => ready());
    const attended = registration(status, { deferStart: true, isCurrent: () => current });
    const manual = registration(status, { deferStart: true, autoContinue: false });
    expect(controller.register(attended)).toBe(true);
    expect(controller.register(manual)).toBe(true);
    expect(controller.start(manual)).toBe(true);
    current = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(status).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it.each([
    { first: ['lark-cli'], second: ['lark-cli', 'bytedcli'] },
    { first: ['lark-cli', 'bytedcli'], second: ['lark-cli'] },
    { first: ['lark-cli', 'bytedcli'], second: undefined },
    { first: undefined, second: ['lark-cli'] },
  ])('allows replacement from $first to $second', async ({ first, second }) => {
    const oldStatus = vi.fn(async () => pending());
    register(oldStatus, { tools: first });
    expect(register(async () => ready(), { requestId: 'cr_next', tools: second })).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(oldStatus).not.toHaveBeenCalled();
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('keeps retryable continuation outcomes on the same single-flight wait', async () => {
    continueAfter.mockResolvedValueOnce('turn_in_progress').mockResolvedValueOnce('submitted');
    const status = vi.fn(async () => ready());
    register(status);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();
    expect(completeCard).not.toHaveBeenCalled();
    expect(controller.size()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(status).toHaveBeenCalledOnce(); // ready is retained; no status re-poll
    expect(refresh).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledTimes(2);
    expect(controller.size()).toBe(0);
  });

  it('settles a refreshed wait when a duplicate registration crosses the deadline after the sweep', async () => {
    const now = vi.fn(() => Date.now());
    controller = createPlatformAuthorizationContinuation({ now, continueAfter: continueAfter as any });
    continueAfter.mockResolvedValue('turn_in_progress');
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(completeCard).not.toHaveBeenCalled();

    // The sweep sees a live wait, but the same-key lookup reaches its deadline.
    now.mockReturnValueOnce(399_999).mockReturnValue(400_000);
    expect(register(async () => ready())).toBe(false);
    expect(completeCard).toHaveBeenCalledExactlyOnceWith('unconfirmed');
    expect(controller.size()).toBe(0);
  });

  it('keeps a late refresh silent if a new request owns the turn after expiry', async () => {
    let release!: (ok: boolean) => void;
    refresh.mockReturnValueOnce(new Promise<boolean>(resolve => { release = resolve; }));
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(300_000);
    expect(controller.size()).toBe(0);

    expect(register(async () => pending(), { requestId: 'cr_2', deferStart: true })).toBe(true);
    release(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(completeCard).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(1);
  });

  it('does not send an expired completion after a newer request already completed on this turn', async () => {
    let release!: (ok: boolean) => void;
    refresh.mockReturnValueOnce(new Promise<boolean>(resolve => { release = resolve; }));
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(300_000);
    expect(controller.size()).toBe(0);

    const newer = vi.fn(async () => undefined);
    expect(register(async () => ({ ...ready(), requestId: 'cr_2' }), {
      requestId: 'cr_2', completeCard: newer,
    })).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(newer).toHaveBeenCalledExactlyOnceWith('submitted');
    expect(controller.size()).toBe(0);
    release(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(completeCard).not.toHaveBeenCalled();
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('keeps a late refresh notice for rejected requests and other sessions', async () => {
    let release!: (ok: boolean) => void;
    refresh.mockReturnValueOnce(new Promise<boolean>(resolve => { release = resolve; }));
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(300_000);

    expect(register(async () => ready())).toBe(false);
    expect(register(async () => ready(), { requestId: 'cr_2', isCurrent: () => false })).toBe(false);
    ds.pendingPrompt = 'temporary';
    expect(register(async () => ready(), { requestId: 'cr_3' })).toBe(false);
    ds.pendingPrompt = undefined;
    const other = { ...ds, session: { ...ds.session, sessionId: 'sess_2' } };
    expect(register(async () => pending(), { ds: other, deferStart: true })).toBe(true);
    release(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(completeCard).toHaveBeenCalledExactlyOnceWith('unconfirmed');
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it('reports an uncertain completion when retryable dispatch lasts until the wait window expires', async () => {
    continueAfter.mockResolvedValue('turn_in_progress');
    const status = vi.fn(async () => ready());
    register(status);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(completeCard).not.toHaveBeenCalled();

    // Retries run on the 5s cadence until the clamped final timer hits the
    // five-minute boundary; the user must still get the uncertain-result card.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(continueAfter.mock.calls.length).toBeGreaterThan(1);
    expect(completeCard).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledWith('unconfirmed');
    expect(controller.size()).toBe(0);
  });

  it('never writes the stale completion card after the wait is dropped during dispatch', async () => {
    let settleDispatch: (outcome: string) => void = () => undefined;
    continueAfter.mockImplementationOnce(() => new Promise<string>(resolve => { settleDispatch = resolve; }));
    const status = vi.fn(async () => ready());
    register(status);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();

    // Human intervention invalidates the wait; a duplicate registration drops it.
    ds.lastHumanMessageAt = 103_000;
    expect(register(status)).toBe(false);
    expect(controller.size()).toBe(0);

    settleDispatch('wait_superseded');
    await vi.advanceTimersByTimeAsync(10);
    expect(completeCard).not.toHaveBeenCalled();
  });

  it('reports uncertain completion when dispatch throws after credentials refresh', async () => {
    continueAfter.mockRejectedValueOnce(new Error('boom'));
    const status = vi.fn(async () => ready());
    register(status);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(completeCard).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledWith('unconfirmed');
    expect(controller.size()).toBe(0);
  });

  it('stays silent when human input supersedes a pending dispatch without a duplicate register', async () => {
    let settleDispatch: (outcome: string) => void = () => undefined;
    continueAfter.mockImplementationOnce(() => new Promise<string>(resolve => { settleDispatch = resolve; }));
    const status = vi.fn(async () => ready());
    register(status);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();

    // Human intervenes while dispatch is in flight; no duplicate register drops
    // the wait, so the post-dispatch liveness recheck must suppress the card.
    ds.lastHumanMessageAt = 103_000;
    settleDispatch('wait_superseded');
    await vi.advanceTimersByTimeAsync(10);
    expect(completeCard).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('still reports unconfirmed when refresh resolves just after the deadline', async () => {
    let releaseRefresh: (ok: boolean) => void = () => undefined;
    refresh.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseRefresh = resolve; }));
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(2_000); // ready -> refresh pending
    vi.setSystemTime(400_001); // past the five-minute boundary; timer not fired
    releaseRefresh(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(completeCard).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledWith('unconfirmed');
  });

  it('register expiry sweep reports unconfirmed for a refreshed wait', async () => {
    continueAfter.mockImplementationOnce(() => new Promise<string>(() => undefined)); // dispatch hangs
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(2_000); // refresh done, dispatch pending
    expect(controller.size()).toBe(1);
    vi.setSystemTime(400_001);
    // A later registration runs the expired-wait cleanup sweep first.
    expect(controller.register(registration(async () => ready(), { requestId: 'cr_other' }))).toBe(true);
    expect(completeCard).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledWith('unconfirmed');
  });

  it('hard deadline closes a wait whose dispatch never settles', async () => {
    continueAfter.mockImplementationOnce(() => new Promise<string>(() => undefined));
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(completeCard).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledWith('unconfirmed');
    expect(controller.size()).toBe(0);
  });

  it('settles an already-refreshed wait when a late duplicate start lands after expiry', async () => {
    continueAfter.mockResolvedValue('turn_in_progress');
    const status = vi.fn(async () => ready());
    const first = registration(status, { deferStart: true });
    const second = registration(status, { deferStart: true });
    expect(controller.register(first)).toBe(true);
    expect(controller.register(second)).toBe(true);
    expect(controller.start(first)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000); // activated, refreshed, retryable dispatch
    expect(continueAfter).toHaveBeenCalledOnce();

    // Clock past the boundary without flushing the deadline callback; the second
    // delivery's card write now confirms and calls start().
    vi.setSystemTime(400_001);
    expect(controller.start(second)).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(completeCard).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledWith('unconfirmed');
    expect(controller.size()).toBe(0);
  });

  it('stays silent when a replaced request refreshes after the newer request took over', async () => {
    let releaseOldRefresh: (ok: boolean) => void = () => undefined;
    refresh.mockImplementationOnce(() => new Promise<boolean>(resolve => { releaseOldRefresh = resolve; }));
    const oldStatus = vi.fn(async () => ready());
    const oldCard = vi.fn(async () => undefined);
    const oldInput = registration(oldStatus, { requestId: 'cr_old', completeCard: oldCard });
    controller.register(oldInput);
    await vi.advanceTimersByTimeAsync(2_000); // old request ready, refresh pending

    // A newer request for the same session/turn replaces the old wait.
    const newCard = vi.fn(async () => undefined);
    const newInput = registration(async () => ready(), { requestId: 'cr_new', completeCard: newCard });
    controller.register(newInput);

    vi.setSystemTime(400_001);
    releaseOldRefresh(true); // old refresh resolves only after replacement + deadline
    await vi.advanceTimersByTimeAsync(10);
    expect(oldCard).not.toHaveBeenCalled();
    expect(controller.size()).toBe(1); // newer wait still owns the turn
  });

  it('a schedule precheck refreshes its completion card but never dispatches a turn', async () => {
    register(async () => ready(), { autoContinue: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenCalledOnce();
    expect(completeCard).toHaveBeenCalledOnce();
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'expired'] as const)('stops on %s without refreshing or continuing', async statusValue => {
    const status = vi.fn(async (): Promise<CredentialRequestStatusResult> =>
      ({ ok: true, requestId: 'cr_1', status: statusValue, expiresAt: 2_000_000 }));
    register(status);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('stops permanently on an old-platform 404', async () => {
    const status = vi.fn(async (): Promise<CredentialRequestStatusResult> => ({ ok: false, reason: 'not_deployed' }));
    register(status);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(status).toHaveBeenCalledOnce();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('retries an indeterminate transport failure but never treats it as authorization', async () => {
    const status = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: 'failed', detail: 'socket' })
      .mockResolvedValueOnce(ready());
    register(status);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(status).toHaveBeenCalledTimes(2);
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('expires the wait at five minutes even while the platform remains pending', async () => {
    const status = vi.fn(async () => pending());
    register(status);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(status).toHaveBeenCalled();
    expect(controller.size()).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it.each([
    ['a newer CLI turn', (session: any) => { session.lastCliInputTurnId = 'om_new'; }],
    ['new human input', (session: any) => { session.lastHumanMessageAt = 101_000; }],
    ['session close', (session: any) => { session.session.status = 'closed'; }],
    ['a queued follow-up', (session: any) => { session.pendingPrompt = 'new work'; }],
    ['a lost session fence', () => undefined],
  ])('stops on %s before a ready answer can continue', async (_label, mutate) => {
    const status = vi.fn(async () => ready());
    const current = _label === 'a lost session fence' ? vi.fn(() => true) : undefined;
    register(status, current ? { isCurrent: current } : {});
    if (_label === 'a lost session fence') current!.mockReturnValue(false);
    else mutate(ds);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('rechecks the turn after the asynchronous credential refresh', async () => {
    refresh.mockImplementation(async () => { ds.lastHumanMessageAt += 1; });
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenCalledOnce();
    expect(completeCard).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it('does not render done or continue when refresh explicitly returns false', async () => {
    refresh.mockResolvedValue(false);
    register(async () => ready());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refresh).toHaveBeenCalledOnce();
    expect(completeCard).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('close is terminal and rejects every later registration', async () => {
    const status = vi.fn(async () => ready());
    controller.close();
    expect(register(status)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);
  });

  it('fails closed when refresh fails and when shutdown disposes the timer', async () => {
    refresh.mockRejectedValueOnce(new Error('grant unavailable'));
    const first = vi.fn(async () => ready());
    register(first);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).not.toHaveBeenCalled();
    expect(controller.size()).toBe(0);

    controller.resetForTest(); // test-only reset permits reusing this controller
    refresh.mockResolvedValue(true);
    const second = vi.fn(async () => ready());
    register(second);
    controller.close();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(second).not.toHaveBeenCalled();
    expect(continueAfter).not.toHaveBeenCalled();
  });

  it('returns false on late duplicate register after a retryable dispatch is superseded by human input (#5743)', async () => {
    continueAfter.mockResolvedValueOnce('turn_in_progress');
    const status = vi.fn(async () => ready());
    expect(register(status)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();
    expect(controller.size()).toBe(1);

    // Human intervenes before the 5s retry fires; next tick drops the wait.
    ds.lastHumanMessageAt = 103_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.size()).toBe(0);
    expect(continueAfter).toHaveBeenCalledOnce();

    // Late duplicate registration for the superseded request must report false
    // (not armed) and must never create a fresh wait or second dispatch.
    expect(register(status, { humanAt: 90_000 })).toBe(false);
    expect(register(status)).toBe(false);
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('returns false immediately when duplicate register arrives after human intervention before retry timer fires (#5743)', async () => {
    continueAfter.mockResolvedValueOnce('turn_in_progress');
    const status = vi.fn(async () => ready());
    expect(register(status)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.size()).toBe(1);

    // Human intervenes while the 5s retry timer is still pending.
    ds.lastHumanMessageAt = 103_000;
    expect(register(status, { humanAt: 90_000 })).toBe(false);
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('keeps a register-dropped stale wait suppressed when a later duplicate carries the new human timestamp (#5743)', async () => {
    continueAfter.mockResolvedValueOnce('turn_in_progress');
    const status = vi.fn(async () => ready());
    expect(register(status)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();
    expect(controller.size()).toBe(1);

    // Human intervenes; the duplicate carrying the old captured timestamp hits
    // the existing-stale branch and retires the wait as terminated.
    ds.lastHumanMessageAt = 103_000;
    expect(register(status, { humanAt: 90_000 })).toBe(false);
    expect(controller.size()).toBe(0);

    // A later redelivery of the same request id is built with the new current
    // timestamp. The terminated tombstone must still block re-arming.
    expect(register(status)).toBe(false);
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('suppresses second sequence and reports false after dispatch_unknown or superseding request (#5743)', async () => {
    continueAfter.mockImplementationOnce(async (_ds: any, _c: any, _d: any, dispatch: any) => {
      dispatch?.onDispatch('dispatch_unknown');
      return 'dispatch_unknown';
    });
    const status = vi.fn(async () => ready());
    expect(register(status)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.size()).toBe(0);
    // Late duplicate after dispatch_unknown must report false AND not start another sequence.
    expect(register(status)).toBe(false);
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(continueAfter).toHaveBeenCalledOnce();

    // Newer requestId supersedes cr_old; late duplicate of cr_old reports false and cannot evict cr_new.
    controller.resetForTest();
    continueAfter.mockResolvedValue('submitted');
    const oldStatus = vi.fn(async () => pending());
    const newStatus = vi.fn(async () => ready());
    expect(register(oldStatus, { requestId: 'cr_old' })).toBe(true);
    expect(register(newStatus, { requestId: 'cr_new' })).toBe(true);
    expect(controller.size()).toBe(1);
    expect(register(oldStatus, { requestId: 'cr_old' })).toBe(false);
    expect(controller.size()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(newStatus).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledTimes(2);
    expect(controller.size()).toBe(0);
  });

  it('returns false when session already has pendingPrompt at register time instead of misreporting armed', () => {
    ds.pendingPrompt = 'queued work';
    const status = vi.fn(async () => ready());
    expect(register(status)).toBe(false);
    expect(controller.size()).toBe(0);
  });

  it('holds a deferred delivery, rolls it back without a new tombstone, and preserves superseded tombstones', async () => {
    const oldStatus = vi.fn(async () => pending());
    expect(controller.register(registration(oldStatus, { requestId: 'cr_old' }))).toBe(true);
    const nextStatus = vi.fn(async () => ready());
    const next = registration(nextStatus, { requestId: 'cr_new', deferStart: true });
    expect(controller.register(next)).toBe(true);
    expect(controller.size()).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(oldStatus).not.toHaveBeenCalled();
    expect(nextStatus).not.toHaveBeenCalled();
    expect(controller.cancel(next)).toBe(true);
    expect(controller.size()).toBe(0);
    expect(register(oldStatus, { requestId: 'cr_old' })).toBe(false);

    // Cancelling the undelivered card must not tombstone its own request id.
    const retry = registration(nextStatus, { requestId: 'cr_new', deferStart: true });
    expect(controller.register(retry)).toBe(true);
    expect(controller.start(retry)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(nextStatus).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('starts a surviving duplicate with its own card callbacks after the first delivery fails', async () => {
    const firstStatus = vi.fn(async () => ready());
    const secondStatus = vi.fn(async () => ready());
    const firstCard = vi.fn(async () => undefined);
    const secondCard = vi.fn(async () => undefined);
    const first = registration(firstStatus, { deferStart: true, completeCard: firstCard });
    const second = registration(secondStatus, { deferStart: true, completeCard: secondCard });
    expect(controller.register(first)).toBe(true);
    expect(controller.register(second)).toBe(true);
    expect(controller.cancel(first)).toBe(true);
    expect(controller.size()).toBe(1);

    expect(controller.start(second)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(firstStatus).not.toHaveBeenCalled();
    expect(secondStatus).toHaveBeenCalledOnce();
    expect(firstCard).not.toHaveBeenCalled();
    expect(secondCard).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('does not let a non-auto first writer downgrade an attended registration or its identity refresh', async () => {
    const attendedRefresh = vi.fn(async () => true);
    const manualRefresh = vi.fn(async () => true);
    const attendedCard = vi.fn(async () => undefined);
    const manualCard = vi.fn(async () => undefined);
    const attended = registration(vi.fn(async () => ready()), {
      deferStart: true, autoContinue: true, refresh: attendedRefresh, completeCard: attendedCard,
    });
    const manual = registration(vi.fn(async () => ready()), {
      deferStart: true, autoContinue: false, openId: 'ou_manual', refresh: manualRefresh, completeCard: manualCard,
    });
    expect(controller.register(attended)).toBe(true);
    expect(controller.register(manual)).toBe(true);

    // The manual card is written first; the attended card succeeds afterwards.
    expect(controller.start(manual)).toBe(true);
    expect(controller.start(attended)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(attendedRefresh).toHaveBeenCalledOnce();
    expect(manualRefresh).not.toHaveBeenCalled();
    expect(manualCard).toHaveBeenCalledOnce();
    expect(manualCard).toHaveBeenCalledWith('submitted');
    expect(attendedCard).not.toHaveBeenCalled();
    expect(continueAfter).toHaveBeenCalledOnce();
    expect(continueAfter.mock.calls[0][1].wait.openId).toBe(attended.openId);
  });

  it('does not cancel an already activated wait when a duplicate delivery fails', async () => {
    const status = vi.fn(async () => ready());
    const original = registration(status, { deferStart: true });
    expect(controller.register(original)).toBe(true);
    expect(controller.start(original)).toBe(true);
    const duplicate = registration(vi.fn(async () => ready()), { deferStart: true });
    expect(controller.register(duplicate)).toBe(true);
    expect(controller.cancel(duplicate)).toBe(true);
    expect(controller.size()).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(status).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledOnce();
  });

  it('keeps a completed duplicate truthful without creating another wait', async () => {
    const status = vi.fn(async () => ready());
    const first = registration(status, { deferStart: true });
    expect(controller.register(first)).toBe(true);
    expect(controller.start(first)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(continueAfter).toHaveBeenCalledOnce();
    expect(controller.size()).toBe(0);

    const duplicate = registration(status, { deferStart: true });
    expect(controller.register(duplicate)).toBe(true);
    expect(controller.registrationCurrent(duplicate)).toBe(true);
    expect(controller.start(duplicate)).toBe(true);
    expect(controller.size()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(status).toHaveBeenCalledOnce();
    expect(continueAfter).toHaveBeenCalledOnce();
  });
});
