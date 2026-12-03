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
});
