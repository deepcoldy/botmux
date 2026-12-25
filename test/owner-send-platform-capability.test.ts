import { describe, expect, it, vi } from 'vitest';
import { createOwnerSendPlatformGate, probeOwnerSendPlatformAuthorization, type OwnerSendPlatformCapabilityVerdict } from '../src/core/owner-send-platform-capability.js';

function fixture() {
  const resolveUnionId = vi.fn(async (_openId: string) => 'on_resolved_owner');
  const probe = vi.fn(async (_unionId: string) => ({
    sendAsUserSupported: true,
    userAuthorizedSendAsUser: true,
  }));
  return { resolveUnionId, probe };
}

describe('owner send_as_user guide capability gate', () => {
  it('requires both application support and the exact union owner authorization', async () => {
    const deps = fixture();
    await expect(probeOwnerSendPlatformAuthorization({ openId: 'ou_owner', unionId: 'on_owner' }, deps)).resolves.toBe(true);
    expect(deps.resolveUnionId).not.toHaveBeenCalled();
    expect(deps.probe).toHaveBeenCalledWith('on_owner');
  });

  it.each([
    { sendAsUserSupported: false, userAuthorizedSendAsUser: true },
    { sendAsUserSupported: true, userAuthorizedSendAsUser: false },
    { sendAsUserSupported: false, userAuthorizedSendAsUser: false },
  ])('fails closed for verdict %j', async verdict => {
    const deps = fixture();
    deps.probe.mockResolvedValue(verdict);
    await expect(probeOwnerSendPlatformAuthorization({ unionId: 'on_owner' }, deps)).resolves.toBe(false);
    expect(deps.probe).toHaveBeenCalledWith('on_owner');
  });

  it('resolves a current open_id owner before probing user authorization', async () => {
    const deps = fixture();
    await expect(probeOwnerSendPlatformAuthorization({ openId: 'ou_current' }, deps)).resolves.toBe(true);
    expect(deps.resolveUnionId).toHaveBeenCalledWith('ou_current');
    expect(deps.probe).toHaveBeenCalledWith('on_resolved_owner');
  });

  it('does not probe when owner identity is missing or cannot be resolved', async () => {
    for (const identity of [undefined, {}, { openId: 'ou_missing' }, { unionId: 'not-a-union' }]) {
      const deps = fixture();
      if (identity?.openId === 'ou_missing') deps.resolveUnionId.mockResolvedValue(null);
      await expect(probeOwnerSendPlatformAuthorization(identity, deps)).resolves.toBe(false);
      expect(deps.probe).not.toHaveBeenCalled();
    }
  });

  it('fails closed on identity lookup and capability probe failures', async () => {
    const lookup = fixture();
    lookup.resolveUnionId.mockRejectedValue(new Error('contact unavailable'));
    await expect(probeOwnerSendPlatformAuthorization({ openId: 'ou_owner' }, lookup)).resolves.toBe(false);
    expect(lookup.probe).not.toHaveBeenCalled();

    const probe = fixture();
    probe.probe.mockRejectedValue(new Error('platform unavailable'));
    await expect(probeOwnerSendPlatformAuthorization({ unionId: 'on_owner' }, probe)).resolves.toBe(false);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

describe('owner-scoped capability cache and in-flight probes', () => {
  it('resolves each current open_id and never reuses a positive verdict after owner changes', async () => {
    let now = 1_000;
    let owner = { openId: 'ou_a' };
    const resolveUnionId = vi.fn(async (openId: string) => `on_${openId.slice(3)}`);
    const probe = vi.fn(async (unionId: string) => ({
      sendAsUserSupported: true,
      userAuthorizedSendAsUser: unionId === 'on_a',
    }));
    const gate = createOwnerSendPlatformGate({ readOwner: () => owner, resolveUnionId, probe, now: () => now });
    await expect(gate.refresh()).resolves.toBe(true);
    expect(gate.cached()).toBe(true);
    await expect(gate.refresh()).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);

    owner = { openId: 'ou_b' };
    expect(gate.cached()).toBe(false);
    await expect(gate.refresh()).resolves.toBe(false);
    expect(resolveUnionId.mock.calls.map(call => call[0])).toEqual(['ou_a', 'ou_b']);
    expect(probe.mock.calls.map(call => call[0])).toEqual(['on_a', 'on_b']);

    now += 60_001;
    probe.mockResolvedValue({ sendAsUserSupported: true, userAuthorizedSendAsUser: true });
    await expect(gate.refresh()).resolves.toBe(true);
    expect(gate.cached()).toBe(true);
  });

  it('keeps a late old-owner completion from clobbering the new owner verdict', async () => {
    let owner = { openId: 'ou_a' };
    const pending = new Map<string, ReturnType<typeof deferred<OwnerSendPlatformCapabilityVerdict>>>();
    const gate = createOwnerSendPlatformGate({
      readOwner: () => owner,
      resolveUnionId: async openId => `on_${openId.slice(3)}`,
      probe: vi.fn((unionId: string) => {
        const next = deferred<OwnerSendPlatformCapabilityVerdict>();
        pending.set(unionId, next);
        return next.promise;
      }),
    });
    const old = gate.refresh();
    owner = { openId: 'ou_b' };
    const current = gate.refresh();
    await vi.waitFor(() => { expect(pending.size).toBe(2); });

    pending.get('on_b')!.resolve({ sendAsUserSupported: true, userAuthorizedSendAsUser: true });
    await expect(current).resolves.toBe(true);
    expect(gate.cached()).toBe(true);
    pending.get('on_a')!.resolve({ sendAsUserSupported: true, userAuthorizedSendAsUser: true });
    await expect(old).resolves.toBe(false);
    expect(gate.cached()).toBe(true);
  });

  it('does not let an old finally clear the current owner in-flight probe', async () => {
    let owner = { openId: 'ou_a' };
    const pending = new Map<string, ReturnType<typeof deferred<OwnerSendPlatformCapabilityVerdict>>>();
    const gate = createOwnerSendPlatformGate({
      readOwner: () => owner,
      resolveUnionId: async openId => `on_${openId.slice(3)}`,
      probe: (unionId: string) => {
        const next = deferred<OwnerSendPlatformCapabilityVerdict>();
        pending.set(unionId, next);
        return next.promise;
      },
    });
    const old = gate.refresh();
    owner = { openId: 'ou_b' };
    const current = gate.refresh();
    await vi.waitFor(() => { expect(pending.size).toBe(2); });
    pending.get('on_a')!.resolve({ sendAsUserSupported: true, userAuthorizedSendAsUser: true });
    await expect(old).resolves.toBe(false);
    expect(gate.refresh()).toBe(current);
  });

  it('does not reuse an in-flight probe from an older owner generation when the owner returns', async () => {
    let owner = { openId: 'ou_a' };
    const pending = new Map<string, Array<ReturnType<typeof deferred<OwnerSendPlatformCapabilityVerdict>>>>();
    const probe = vi.fn((unionId: string) => {
      const next = deferred<OwnerSendPlatformCapabilityVerdict>();
      const entries = pending.get(unionId) ?? [];
      entries.push(next);
      pending.set(unionId, entries);
      return next.promise;
    });
    const gate = createOwnerSendPlatformGate({
      readOwner: () => owner,
      resolveUnionId: async openId => `on_${openId.slice(3)}`,
      probe,
    });
    const first = gate.refresh();
    owner = { openId: 'ou_b' };
    const second = gate.refresh();
    owner = { openId: 'ou_a' };
    const third = gate.refresh();
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(3));

    pending.get('on_b')![0]!.resolve({ sendAsUserSupported: true, userAuthorizedSendAsUser: true });
    await expect(second).resolves.toBe(false);
    pending.get('on_a')![1]!.resolve({ sendAsUserSupported: true, userAuthorizedSendAsUser: true });
    await expect(third).resolves.toBe(true);
    pending.get('on_a')![0]!.resolve({ sendAsUserSupported: true, userAuthorizedSendAsUser: true });
    await expect(first).resolves.toBe(false);
    expect(gate.cached()).toBe(true);
  });
});
