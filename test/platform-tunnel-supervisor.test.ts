import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformBinding } from '../src/platform/binding.js';
import { PlatformTunnelSupervisor } from '../src/platform/tunnel-supervisor.js';

const A = 'https://platform.example.com';
const B = 'https://staging.example.com';

function binding(platformUrl: string, machineId: string, token = `token-${machineId}`): PlatformBinding {
  return { platformUrl, machineId, machineToken: token, name: machineId };
}

describe('PlatformTunnelSupervisor', () => {
  let desired: PlatformBinding[];
  let removed: PlatformBinding[];
  let starts: Array<{ binding: PlatformBinding; stop: ReturnType<typeof vi.fn>; hooks: { onUnbound: (binding: PlatformBinding) => void } }>;

  beforeEach(() => {
    desired = [];
    removed = [];
    starts = [];
  });

  function supervisor(failFor?: string, removalFailures = { count: 0 }): PlatformTunnelSupervisor {
    return new PlatformTunnelSupervisor({
      readBindings: () => desired.map(item => ({ ...item })),
      startTunnel: (source, hooks) => {
        if (source.platformUrl === failFor) throw new Error('dial failed');
        const entry = { binding: { ...source }, stop: vi.fn(), hooks };
        starts.push(entry);
        return { stop: entry.stop };
      },
      removeBinding: (platformUrl, expected) => {
        if (removalFailures.count > 0) {
          removalFailures.count--;
          throw new Error('read-only binding file');
        }
        const current = desired.find(item => item.platformUrl === platformUrl);
        if (!current || current.machineId !== expected.machineId || current.machineToken !== expected.machineToken) {
          return { removed: [], remaining: desired };
        }
        const removedRows = desired.filter(item => item.platformUrl === platformUrl);
        desired = desired.filter(item => item.platformUrl !== platformUrl);
        return { removed: removedRows, remaining: desired };
      },
      onBindingRemoved: source => { removed.push(source); },
    });
  }

  it('starts and retains independent sibling tunnels across an unrelated removal', () => {
    const a = binding(A, 'machine-a');
    const b = binding(B, 'machine-b');
    desired = [a, b];
    const supervisorInstance = supervisor();
    supervisorInstance.reconcile();
    expect(starts.map(item => item.binding.platformUrl)).toEqual([A, B]);

    desired = [b];
    supervisorInstance.reconcile();
    expect(starts[0]?.stop).toHaveBeenCalledTimes(1);
    expect(starts[1]?.stop).not.toHaveBeenCalled();
    expect(removed.map(item => item.platformUrl)).toEqual([A]);
    expect(supervisorInstance.status()).toEqual([{ platformUrl: B, machineId: 'machine-b', running: true }]);
  });

  it('rebuilds only the tunnel whose credentials changed', () => {
    desired = [binding(A, 'machine-a'), binding(B, 'machine-b')];
    const supervisorInstance = supervisor();
    supervisorInstance.reconcile();
    desired = [binding(A, 'machine-a', 'new-token'), binding(B, 'machine-b')];
    supervisorInstance.reconcile();

    expect(starts).toHaveLength(3);
    expect(starts[0]?.stop).toHaveBeenCalledTimes(1);
    expect(starts[1]?.stop).not.toHaveBeenCalled();
    expect(starts[2]?.binding).toMatchObject({ platformUrl: A, machineToken: 'new-token' });
  });

  it('remote unbound removes only its source platform', () => {
    const a = binding(A, 'machine-a');
    desired = [a, binding(B, 'machine-b')];
    const supervisorInstance = supervisor();
    supervisorInstance.reconcile();
    starts[0]?.hooks.onUnbound(a);

    expect(desired.map(item => item.platformUrl)).toEqual([B]);
    expect(starts[0]?.stop).toHaveBeenCalledTimes(1);
    expect(starts[1]?.stop).not.toHaveBeenCalled();
    expect(removed.map(item => item.platformUrl)).toEqual([A]);
  });

  it('a delayed unbound from an old generation cannot delete the replacement', () => {
    const old = binding(A, 'machine-a', 'old-token');
    desired = [old, binding(B, 'machine-b')];
    const supervisorInstance = supervisor();
    supervisorInstance.reconcile();
    const oldHooks = starts[0]!.hooks;
    desired = [binding(A, 'machine-a', 'new-token'), binding(B, 'machine-b')];
    supervisorInstance.reconcile();
    const newHandle = starts[2]!.stop;

    oldHooks.onUnbound(old);
    expect(desired.find(item => item.platformUrl === A)?.machineToken).toBe('new-token');
    expect(newHandle).not.toHaveBeenCalled();
    expect(starts[1]?.stop).not.toHaveBeenCalled();
    // A stale-generation frame must not emit a revocation callback for the
    // identity it carries (the replacement stays live and untouched).
    expect(removed).toEqual([]);
  });

  it('failed remote-unbound persistence stops reporting live and retries the exact identity', () => {
    const a = binding(A, 'machine-a');
    desired = [a, binding(B, 'machine-b')];
    const supervisorInstance = supervisor(undefined, { count: 2 });
    supervisorInstance.reconcile();
    starts[0]?.hooks.onUnbound(a);

    expect(starts[0]?.stop).toHaveBeenCalledTimes(1);
    expect(starts[1]?.stop).not.toHaveBeenCalled();
    expect(supervisorInstance.status().map(item => item.running)).toEqual([false, true]);
    expect(desired).toHaveLength(2); // first write failed; durable file is unchanged

    supervisorInstance.reconcile(); // first retry still fails; revoked A must stay stopped
    expect(desired).toHaveLength(2);
    expect(starts).toHaveLength(2);

    supervisorInstance.reconcile(); // a later periodic reconciliation succeeds
    expect(desired.map(item => item.platformUrl)).toEqual([B]);
    expect(starts).toHaveLength(2); // revoked A was not restarted while deletion was pending
    expect(starts[1]?.stop).not.toHaveBeenCalled();
  });

  it('one startup failure does not block other platforms and stopAll closes every live handle', () => {
    desired = [binding(A, 'machine-a'), binding(B, 'machine-b')];
    const supervisorInstance = supervisor(A);
    supervisorInstance.reconcile();
    expect(starts.map(item => item.binding.platformUrl)).toEqual([B]);
    expect(supervisorInstance.status().map(item => item.running)).toEqual([false, true]);
    supervisorInstance.stopAll();
    expect(starts[0]?.stop).toHaveBeenCalledTimes(1);
  });
});
