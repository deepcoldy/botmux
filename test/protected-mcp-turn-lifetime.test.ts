import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtectedMcpTurnLifetime } from '../src/core/plugins/mcp/protected-turn-lifetime.js';
import type { GatewayTrustedTurnIdentity } from '../src/core/plugins/mcp/gateway.js';

const identity = (): GatewayTrustedTurnIdentity => ({
  turnId: 'om_test', identityTurnId: 'om_test', caller: {
    senderType: 'user', requestUserUnionId: 'on_test', requestLarkAppId: 'cli_test',
  }, sessionOrigin: { bindingId: 'binding', runtime: { runtimeId: 'runtime', epoch: 1 } },
});

afterEach(() => vi.useRealTimers());

describe('host-observed protected MCP turn work', () => {
  it('cannot reuse a scheduled lease under a different task binding', () => {
    vi.useFakeTimers();
    const turnId = 'schedule:synthetic_task:00000000-0000-4000-8000-000000000001';
    const current = { ...identity(), turnId, identityTurnId: turnId,
      caller: { ...identity().caller!, source: 'schedule_creator' as const, taskId: 'synthetic_task' } };
    const original = structuredClone(current);
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const finish = work.begin({ identity: original, deadlineMs: Date.now() + 1000,
      signal: new AbortController().signal });
    expect(finish.isCurrent(original)).toBe(true);
    current.caller.taskId = 'different_task';
    expect(work.holds(turnId)).toBe(false);
    expect(finish.isCurrent(original)).toBe(false);
    expect(() => work.begin({ identity: original, deadlineMs: Date.now() + 1000,
      signal: new AbortController().signal })).toThrow('protected_mcp_call_stale');
    work.clear();
  });
  it('waits for every call, coalesces terminal edges and settles each call once', async () => {
    vi.useFakeTimers();
    const current = identity();
    const stops = vi.fn();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current, onStop: stops });
    const begin = () => work.begin({ identity: current, deadlineMs: Date.now() + 1_200_000, signal: new AbortController().signal });
    const first = begin(), second = begin();
    const terminal = vi.fn(), duplicate = vi.fn();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(work.deferTerminal('om_test', undefined, terminal)).toBe(true);
    expect(work.deferTerminal('om_test', undefined, duplicate)).toBe(true);
    first(); first();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(work.holds('om_test')).toBe(true);
    expect(terminal).not.toHaveBeenCalled();
    second(); await vi.advanceTimersByTimeAsync(0);
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(duplicate).not.toHaveBeenCalled();
    expect(stops).toHaveBeenCalledTimes(2);
    expect(work.holds('om_test')).toBe(false);
  });

  it.each(['settled', 'cancelled'] as const)('uses the surviving call fence after an earlier call is %s', async reason => {
    vi.useFakeTimers();
    const current = identity(), terminal = vi.fn();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const abort = new AbortController();
    const first = work.begin({ identity: current, deadlineMs: Date.now() + 1000,
      signal: abort.signal, authorityCurrent: () => true });
    await vi.advanceTimersByTimeAsync(500);
    const second = work.begin({ identity: current, deadlineMs: Date.now() + 1000,
      signal: new AbortController().signal, authorityCurrent: () => true });
    expect(work.deferTerminal(current.turnId!, undefined, terminal)).toBe(true);
    if (reason === 'settled') first(); else abort.abort();
    await vi.advanceTimersByTimeAsync(600);
    expect(work.holds(current.turnId)).toBe(true);
    second(); await vi.advanceTimersByTimeAsync(0);
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(work.holds(current.turnId)).toBe(false);
  });

  it('publishes the latest outstanding deadline and clears it only when all calls end', () => {
    vi.useFakeTimers();
    const current = identity(), onChange = vi.fn();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current, onChange });
    const firstDeadline = Date.now() + 1000, lastDeadline = Date.now() + 2000;
    const first = work.begin({ identity: current, deadlineMs: firstDeadline, signal: new AbortController().signal });
    const second = work.begin({ identity: current, deadlineMs: lastDeadline, signal: new AbortController().signal });
    expect(onChange).toHaveBeenLastCalledWith(lastDeadline);
    second();
    expect(onChange).toHaveBeenLastCalledWith(firstDeadline);
    first();
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    first(); second();
    expect(onChange).toHaveBeenCalledTimes(4);
  });

  it('checks the absolute deadline before the timeout callback runs', () => {
    vi.useFakeTimers();
    const current = identity(), now = vi.fn(() => 0);
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current, now });
    const lease = work.begin({ identity: current, deadlineMs: 1000, signal: new AbortController().signal });
    now.mockReturnValue(1000);
    expect(lease.isCurrent(current)).toBe(false);
    expect(work.holds(current.turnId)).toBe(false);
    work.clear();
  });

  it('does not throw when the deadline crosses between holds and terminal lookup', () => {
    vi.useFakeTimers();
    const current = identity(), now = vi.fn(() => 0);
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current, now });
    work.begin({ identity: current, deadlineMs: 1000, signal: new AbortController().signal });
    now.mockReturnValueOnce(999).mockReturnValue(1000);
    expect(work.deferTerminal(current.turnId!, undefined, vi.fn())).toBe(false);
    work.clear();
  });

  it.each(['turn', 'attempt', 'principal', 'runtime'] as const)('cannot retire or borrow a superseding %s scope', async field => {
    vi.useFakeTimers();
    let current: GatewayTrustedTurnIdentity = identity();
    const original = structuredClone(current);
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const finish = work.begin({ identity: original, deadlineMs: Date.now() + 5000, signal: new AbortController().signal });
    const terminal = vi.fn();
    work.deferTerminal('om_test', undefined, terminal);
    if (field === 'turn') current = { ...current, turnId: 'om_next', identityTurnId: 'om_next' };
    if (field === 'attempt') current = { ...current, dispatchAttempt: 2 };
    if (field === 'principal') current = { ...current, caller: { ...current.caller!, requestUserUnionId: 'on_other' } };
    if (field === 'runtime') current.sessionOrigin!.runtime!.epoch = 2;
    expect(work.holds('om_test')).toBe(false);
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect(terminal).not.toHaveBeenCalled();
    expect(() => work.begin({ identity: original, deadlineMs: Date.now() + 5000, signal: new AbortController().signal })).toThrow('protected_mcp_call_stale');
  });

  it.each(['cancelled', 'timeout', 'revoked'] as const)('removes a %s call and never resurrects its deferred completion', async reason => {
    vi.useFakeTimers();
    let current: GatewayTrustedTurnIdentity | undefined = identity();
    const stops = vi.fn(), terminal = vi.fn();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current, onStop: stops });
    const abort = new AbortController();
    const finish = work.begin({ identity: current!, deadlineMs: Date.now() + 1000, signal: abort.signal });
    work.deferTerminal('om_test', undefined, terminal);
    if (reason === 'revoked') { work.revoke('om_test'); current = undefined; }
    if (reason === 'cancelled') { current = undefined; abort.abort(); }
    if (reason === 'timeout') { current = undefined; await vi.advanceTimersByTimeAsync(1000); }
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect(work.holds('om_test')).toBe(false);
    expect(terminal).not.toHaveBeenCalled();
    expect(stops).toHaveBeenCalledExactlyOnceWith({ turnId: 'om_test', dispatchAttempt: undefined, reason });
  });

  it('clear drops old completion and its timers before a replacement runtime starts', async () => {
    vi.useFakeTimers();
    const current = identity(), terminal = vi.fn();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const finish = work.begin({ identity: current, deadlineMs: Date.now() + 5000, signal: new AbortController().signal });
    work.deferTerminal('om_test', undefined, terminal);
    work.clear(); finish(); await vi.advanceTimersByTimeAsync(5000);
    expect(terminal).not.toHaveBeenCalled();
    expect(work.holds('om_test')).toBe(false);
  });

  // R8 P2-1: the resume microtask must re-check the window. A new call for the
  // same turn beginning before the microtask runs re-hangs the terminal instead
  // of letting the completed turn retire while the new delivery is held.
  it('re-hangs the deferred terminal when a new call begins before the resume microtask', async () => {
    vi.useFakeTimers();
    const current = identity();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const finishFirst = work.begin({ identity: current, deadlineMs: Date.now() + 60_000, signal: new AbortController().signal });
    const terminal = vi.fn();
    expect(work.deferTerminal('om_test', undefined, terminal)).toBe(true);
    finishFirst(); // last call settled: terminal popped, resume microtask queued
    const finishSecond = work.begin({ identity: current, deadlineMs: Date.now() + 60_000, signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(0); // resume microtask sees the new call -> re-hang
    expect(terminal).not.toHaveBeenCalled();
    expect(work.holds('om_test')).toBe(true);
    // A duplicate deferral while held coalesces onto the re-hung terminal.
    expect(work.deferTerminal('om_test', undefined, vi.fn())).toBe(true);
    finishSecond();
    await vi.advanceTimersByTimeAsync(0); // new call settled -> resume once
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(work.holds('om_test')).toBe(false);
  });

  // R8 P2-2: abort/timeout must not resume a deferred completed terminal while
  // the turn identity is still temporarily matching (the real window the
  // earlier cases masked by clearing currentIdentity first).
  it.each(['cancelled', 'timeout'] as const)('discards the deferred terminal on %s with identity still matching', async (reason) => {
    vi.useFakeTimers();
    const current = identity();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const abort = new AbortController();
    const finish = work.begin({ identity: current, deadlineMs: Date.now() + 1_000, signal: abort.signal });
    const terminal = vi.fn();
    expect(work.deferTerminal('om_test', undefined, terminal)).toBe(true);
    if (reason === 'cancelled') abort.abort();
    else await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(terminal).not.toHaveBeenCalled();
    expect(work.holds('om_test')).toBe(false);
    // The parked callback was discarded: with no hold, deferral refuses and a
    // later terminal can be registered fresh.
    expect(work.deferTerminal('om_test', undefined, terminal)).toBe(false);
    finish(); // gateway finally settle is a no-op after the early stop
    await vi.advanceTimersByTimeAsync(0);
    expect(terminal).not.toHaveBeenCalled();
  });
  it('authorizes only the frozen admitted call across a newer foreground turn', async () => {
    vi.useFakeTimers();
    let current = identity(), runtimeCurrent = true;
    const original = structuredClone(current);
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const finish = work.begin({ identity: original, authorityCurrent: () => runtimeCurrent,
      deadlineMs: Date.now() + 120_000, signal: new AbortController().signal });
    const terminal = vi.fn();
    work.deferTerminal(original.turnId!, undefined, terminal);
    current = { ...current, turnId: 'om_progress', identityTurnId: 'om_progress' };
    expect(work.holds(original.turnId)).toBe(true);
    expect(finish.isCurrent(original)).toBe(true);
    for (const changed of [current,
      { ...original, caller: { ...original.caller!, requestUserUnionId: 'on_other' } },
      { ...original, caller: { ...original.caller!, requestLarkAppId: 'cli_other' } },
      { ...original, dispatchAttempt: 2 },
      { ...original, sessionOrigin: { ...original.sessionOrigin!, runtime: { runtimeId: 'other', epoch: 1 } } },
    ]) expect(finish.isCurrent(changed)).toBe(false);
    expect(() => work.begin({ identity: original, deadlineMs: Date.now() + 1000,
      signal: new AbortController().signal, authorityCurrent: () => true })).toThrow(/stale/);
    work.revoke('om_progress'); // retiring progress does not retire the old admitted call
    expect(finish.isCurrent(original)).toBe(true);
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(finish.isCurrent(original)).toBe(false);
    expect(current.turnId).toBe('om_progress');
    runtimeCurrent = false;
  });

  it.each(['revoke', 'clear'] as const)('discards an already scheduled completion on %s', async action => {
    const current = identity(), terminal = vi.fn();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const finish = work.begin({ identity: current, deadlineMs: Date.now() + 60_000,
      signal: new AbortController().signal, authorityCurrent: () => true });
    work.deferTerminal(current.turnId!, undefined, terminal);
    finish();
    if (action === 'clear') work.clear(); else work.revoke(current.turnId!);
    await Promise.resolve();
    expect(terminal).not.toHaveBeenCalled();
    expect(finish.isCurrent(current)).toBe(false);
  });

  it.each(['abort', 'close', 'runtime', 'deadline'] as const)('revokes admitted authority on %s without borrowing a newer turn', async reason => {
    vi.useFakeTimers();
    let current = identity(), runtimeCurrent = true;
    const original = structuredClone(current), abort = new AbortController();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const finish = work.begin({ identity: original, authorityCurrent: () => runtimeCurrent,
      deadlineMs: Date.now() + 1000, signal: abort.signal });
    const terminal = vi.fn(); work.deferTerminal(original.turnId!, undefined, terminal);
    current = { ...current, turnId: 'om_progress', identityTurnId: 'om_progress' };
    if (reason === 'abort') abort.abort();
    if (reason === 'close') work.clear();
    if (reason === 'runtime') runtimeCurrent = false;
    if (reason === 'deadline') await vi.advanceTimersByTimeAsync(1000);
    expect(finish.isCurrent(original)).toBe(false);
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect(terminal).not.toHaveBeenCalled();
  });

});
