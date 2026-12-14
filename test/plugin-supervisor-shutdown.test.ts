import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopPluginServices } from '../src/core/plugins/service-manager.js';
import { pluginSupervisorAlive, shutdownPluginSupervisor, supervisorIdentityConflict, supervisorProvenActive } from '../src/core/plugins/supervisor-client.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { pluginSupervisorDir, pluginSupervisorDesiredPath, pluginSupervisorResultPath, pluginSupervisorStatePath } from '../src/core/plugins/supervisor-store.js';

const runtime = vi.hoisted(() => ({ identity: vi.fn(), zombie: vi.fn(), signal: vi.fn() }));
vi.mock('../src/utils/process-identity.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/process-identity.js')>(),
  readDurableProcessIdentity: runtime.identity,
  readFleetDurableProcessIdentity: runtime.identity,
  isLinuxZombie: runtime.zombie,
}));
vi.mock('../src/core/fleet-process-identity.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/fleet-process-identity.js')>(),
  signalAttestedFleetProcess: runtime.signal,
}));

// Exercise the same service-manager seam used by the explicit CLI flag.
const stopAll = () => stopPluginServices(undefined, { shutdownSupervisor: true } as any);

describe('explicit plugin host shutdown failures', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plugin-shutdown-'));
    vi.stubEnv('HOME', home);
    mkdirSync(pluginSupervisorDir(), { recursive: true });
    runtime.identity.mockReset().mockReturnValue('known-birth');
    runtime.zombie.mockReset().mockReturnValue(false);
    runtime.signal.mockReset().mockReturnValue(true); // never signal the test process
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const result = (extra: object = {}) => writeFileSync(pluginSupervisorResultPath(), JSON.stringify({
    revision: '', pid: process.pid, ...extra,
  }));
  const state = (value: object) => writeFileSync(pluginSupervisorStatePath(), JSON.stringify(value));

  it('does not accept a missing host with an outstanding running desired member', async () => {
    writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify({ revision: 'pending', target: 'lost',
      services: { lost: { running: true, spec: { name: 'botmux-plugin-lost', external: { command: '/bin/echo' } } } },
    }));
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_shutdown_incomplete');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('validates corrupt desired state even when the host has never published a result', async () => {
    writeFileSync(pluginSupervisorDesiredPath(), '[]');
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_invalid_desired_state');
  });
  it('rejects a live host without a recorded birth identity', async () => {
    result();
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_unknown');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('rejects an unreadable live birth identity', async () => {
    result({ processStart: 'known-birth' });
    runtime.identity.mockReturnValue(undefined);
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_unknown');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('does not treat a zombie host result as a live supervisor', () => {
    result({ processStart: 'known-birth' });
    runtime.zombie.mockReturnValue(true);
    expect(pluginSupervisorAlive()).toBe(false);
  });
  it('rechecks host exit after reading its durable identity', () => {
    result({ processStart: 'known-birth' });
    runtime.zombie.mockReturnValueOnce(false).mockReturnValue(true);
    expect(pluginSupervisorAlive()).toBe(false);
  });
  it('rejects a recycled host PID', async () => {
    result({ processStart: 'old-birth' });
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_mismatch');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('rejects ownership uncertainty when the result is missing but the lock remains', async () => {
    writeFileSync(join(pluginSupervisorDir(), 'owner.lock'), 'unknown');
    // The strict direct helper still refuses uncertainty; the public stopAll
    // recovery path is exercised with real lock arbitration in integration.
    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_identity_unknown');
  });
  it('does not treat the completed pid-zero state as an identity conflict', () => {
    state({ supervisorPid: 0, procs: [] });
    expect(supervisorIdentityConflict(undefined)).toBe(false);
  });
  it('rechecks exit after the state identity read in proven-active', () => {
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    // Pre-identity liveness observes the live host; it exits/zombies while the
    // identity snapshot is read and its birth record still matches.
    runtime.zombie.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(supervisorProvenActive()).toBe(false);
  });
  it('still proves a live matching state host as active (positive control)', () => {
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    expect(supervisorProvenActive()).toBe(true);
  });
  it('rechecks exit after the owner-lock identity read in proven-active', () => {
    const procStart = readProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    writeFileSync(join(pluginSupervisorDir(), 'owner.lock'),
      JSON.stringify({ pid: process.pid, procStart }));
    runtime.zombie.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(supervisorProvenActive()).toBe(false);
  });
  it('still proves a live matching owner-lock holder as active (positive control)', () => {
    const procStart = readProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    writeFileSync(join(pluginSupervisorDir(), 'owner.lock'),
      JSON.stringify({ pid: process.pid, procStart }));
    expect(supervisorProvenActive()).toBe(true);
  });
  it('rejects conflicting durable host records before attempting a signal', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: 2_147_483_647, procs: [] });
    runtime.signal.mockReturnValue(false);
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_mismatch');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('rejects a reused host PID when its state birth identity disagrees', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'old-birth', procs: [] });
    runtime.signal.mockReturnValue(false);
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_mismatch');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('rejects a host state without a recorded birth identity', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, procs: [] });
    runtime.signal.mockReturnValue(false);
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_unknown');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('reports a host exit timeout instead of accepting signal delivery as completion', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    vi.useFakeTimers();
    const assertion = expect(stopAll()).rejects.toThrow('plugin_supervisor_shutdown_timeout');
    await vi.waitFor(() => expect(runtime.signal).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
  });
  it('does not let a historical result error veto a later shutdown retry', async () => {
    result({ processStart: 'known-birth', error: 'old stop failure' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    runtime.signal.mockImplementation(() => {
      state({ supervisorPid: 0, procs: [] });
      runtime.zombie.mockReturnValue(true);
      return true;
    });
    await expect(stopAll()).resolves.toEqual([]);
    expect(runtime.signal).toHaveBeenCalledTimes(1);
  });
  it('accepts a host exit between the post-signal liveness and identity reads', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    runtime.signal.mockImplementation(() => {
      state({ supervisorPid: 0, procs: [] });
      runtime.identity.mockReturnValue(undefined);
      // First post-signal liveness check observes the running host; the identity
      // read then loses the /proc entry as the host exits. The completion recheck
      // observes the zombie and must accept the already-durable shutdown.
      runtime.zombie.mockReturnValueOnce(false).mockReturnValue(true);
      return true;
    });
    await expect(stopAll()).resolves.toEqual([]);
    expect(runtime.signal).toHaveBeenCalledTimes(1);
  });
  it('rejects a post-signal identity loss while the host remains live', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    runtime.signal.mockImplementation(() => {
      state({ supervisorPid: 0, procs: [] });
      runtime.identity.mockReturnValue(undefined);
      return true;
    });
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_unknown');
  });
  it('accepts a host exit in the failed-signal branch when the identity reread loses the proc', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    runtime.signal.mockImplementation(() => {
      state({ supervisorPid: 0, procs: [] });
      runtime.identity.mockReturnValue(undefined);
      // The failed-signal recheck observes the live host; the identity reread
      // loses the /proc entry as it exits; the catch recheck sees the zombie.
      runtime.zombie.mockReturnValueOnce(false).mockReturnValue(true);
      return false;
    });
    await expect(stopAll()).resolves.toEqual([]);
    expect(runtime.signal).toHaveBeenCalledTimes(1);
  });
  it('rejects identity loss in the failed-signal branch while the host stays live', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    runtime.signal.mockImplementation(() => {
      state({ supervisorPid: 0, procs: [] });
      runtime.identity.mockReturnValue(undefined);
      return false;
    });
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_unknown');
  });
  it('does not skip durable cleanup validation after the post-signal exit race', async () => {
    const unfinished = { name: 'botmux-plugin-lost', appId: '', pid: 0, status: 'launching' };
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [unfinished] });
    runtime.signal.mockImplementation(() => {
      state({ supervisorPid: 0, procs: [unfinished] });
      runtime.identity.mockReturnValue(undefined);
      runtime.zombie.mockReturnValueOnce(false).mockReturnValue(true);
      return true;
    });
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_shutdown_incomplete');
  });
  it('accepts a zombie host only after its completed state is durable', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    runtime.signal.mockImplementation(() => {
      state({ supervisorPid: 0, procs: [] });
      runtime.zombie.mockReturnValue(true);
      return true;
    });
    vi.useFakeTimers();
    const completion = expect(stopAll()).resolves.toEqual([]);
    await vi.waitFor(() => expect(runtime.signal).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(20_000);
    await completion;
  });
  it('rejects a zombie host while its durable state is still incomplete', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth',
      procs: [{ name: 'botmux-plugin-lost', appId: '', pid: 0, status: 'launching' }] });
    runtime.zombie.mockReturnValue(true);
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_shutdown_incomplete');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('ignores a retained result whose live PID belongs to a new process after completion', async () => {
    result({ processStart: 'old-birth' });
    state({ supervisorPid: 0, procs: [] });
    await expect(stopAll()).resolves.toEqual([]);
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it.each(['matching', 'missing'])(
    'accepts host exit before the initial owner assertion when cleanup is durable (%s identity)',
    async identityState => {
      result({ processStart: 'known-birth' });
      state({ supervisorPid: 0, procs: [] });
      runtime.identity.mockReturnValue(identityState === 'matching' ? 'known-birth' : undefined);
      runtime.zombie.mockReturnValueOnce(false).mockReturnValue(true);
      await expect(shutdownPluginSupervisor()).resolves.toBeUndefined();
      expect(runtime.signal).not.toHaveBeenCalled();
    },
  );
  it('accepts host exit during the initial owner assertion after the liveness rechecks', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: 0, procs: [] });
    runtime.zombie
      .mockReturnValueOnce(false) // durable-state recheck after the identity read
      .mockReturnValueOnce(false) // common exit check immediately before the owner assertion
      .mockReturnValue(true); // final check inside the owner-assertion catch
    await expect(shutdownPluginSupervisor()).resolves.toBeUndefined();
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('accepts host exit during the second pre-signal owner assertion after durable cleanup', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    let identityCalls = 0;
    runtime.identity.mockImplementation(() => {
      identityCalls += 1;
      if (identityCalls === 2) {
        // The host disappears while the second identity read is in flight and
        // durable shutdown state is completed by the exit path.
        state({ supervisorPid: 0, procs: [] });
        return undefined;
      }
      return 'known-birth';
    });
    let zombieCalls = 0;
    runtime.zombie.mockImplementation(() => {
      zombieCalls += 1;
      return zombieCalls >= 3;
    });

    await expect(shutdownPluginSupervisor()).resolves.toBeUndefined();
    expect(runtime.signal).not.toHaveBeenCalled();
    expect(identityCalls).toBe(2);
  });
  it('rejects identity loss at the second pre-signal assertion while the host remains live', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    let identityCalls = 0;
    runtime.identity.mockImplementation(() => {
      identityCalls += 1;
      return identityCalls === 2 ? undefined : 'known-birth';
    });
    runtime.zombie.mockReturnValue(false);

    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_identity_unknown');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('accepts a state-cleared mismatch at the second pre-signal assertion after durable cleanup', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    let identityCalls = 0;
    runtime.identity.mockImplementation(() => {
      identityCalls += 1;
      if (identityCalls === 2) {
        // Birth identity was read successfully, but the exit path clears the
        // durable supervisor PID before owner-state validation runs.
        state({ supervisorPid: 0, procs: [] });
      }
      return 'known-birth';
    });
    let zombieCalls = 0;
    runtime.zombie.mockImplementation(() => {
      zombieCalls += 1;
      return zombieCalls >= 3;
    });

    await expect(shutdownPluginSupervisor()).resolves.toBeUndefined();
    expect(runtime.signal).not.toHaveBeenCalled();
    expect(identityCalls).toBe(2);
  });
  it('rejects a mismatch at the second pre-signal assertion while the host remains live', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    let identityCalls = 0;
    runtime.identity.mockImplementation(() => {
      identityCalls += 1;
      return identityCalls === 2 ? 'different-birth' : 'known-birth';
    });
    runtime.zombie.mockReturnValue(false);

    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_identity_mismatch');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('rejects a state-cleared mismatch at the second assertion when cleanup is durable but the host is still live', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    let identityCalls = 0;
    runtime.identity.mockImplementation(() => {
      identityCalls += 1;
      if (identityCalls === 2) {
        // Birth identity still matches the live PID; only the durable owner PID
        // was cleared. Durable completeness alone must not declare the host gone.
        state({ supervisorPid: 0, procs: [] });
      }
      return 'known-birth';
    });
    runtime.zombie.mockReturnValue(false);

    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_identity_mismatch');
    expect(runtime.signal).not.toHaveBeenCalled();
    expect(identityCalls).toBe(2);
  });
  it('does not accept the second-assertion exit race while durable cleanup is unfinished', async () => {
    const unfinished = { name: 'botmux-plugin-lost', appId: '', pid: 0, status: 'launching' };
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    let identityCalls = 0;
    runtime.identity.mockImplementation(() => {
      identityCalls += 1;
      if (identityCalls === 2) {
        // The host exits and its state write clears the supervisor pid but
        // leaves a member still launching; the identity read then loses proc.
        state({ supervisorPid: 0, procs: [unfinished] });
        return undefined;
      }
      return 'known-birth';
    });
    runtime.zombie
      .mockReturnValueOnce(false) // common exit check before the first owner assertion
      .mockReturnValueOnce(false) // liveness recheck before the second owner assertion
      .mockReturnValue(true); // recheck inside the second-assertion catch
    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_shutdown_incomplete');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('keeps an identity contradiction fatal at the second pre-signal assertion', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: process.pid, supervisorProcessStart: 'known-birth', procs: [] });
    let identityCalls = 0;
    runtime.identity.mockImplementation(() => {
      identityCalls += 1;
      // The second read returns a different birth (e.g. a recycled pid); the
      // exact identity_unknown whitelist must not swallow the mismatch.
      return identityCalls === 2 ? 'different-birth' : 'known-birth';
    });
    runtime.zombie
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_identity_mismatch');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('does not skip durable cleanup validation after the initial-owner exit race', async () => {
    const unfinished = { name: 'botmux-plugin-lost', appId: '', pid: 0, status: 'launching' };
    result({ processStart: 'known-birth' });
    state({ supervisorPid: 0, procs: [unfinished] });
    runtime.zombie.mockReturnValueOnce(false).mockReturnValue(true);
    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_shutdown_incomplete');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('does not let a completed state conceal the same still-live host generation', async () => {
    result({ processStart: 'known-birth' });
    state({ supervisorPid: 0, procs: [] });
    await expect(stopAll()).rejects.toThrow('plugin_supervisor_identity_mismatch');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('rejects a dead host with unfinished member state', async () => {
    result({ pid: 2_147_483_647, processStart: 'old-birth' });
    state({ supervisorPid: 2_147_483_647, procs: [{ name: 'botmux-plugin-lost', appId: '', pid: 0, status: 'launching' }] });
    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_shutdown_incomplete');
  });
  it('rejects a dead host whose durable process-state file vanished', async () => {
    result({ pid: 2_147_483_647, processStart: 'old-birth' });
    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_shutdown_incomplete');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
  it('rejects a still live member after the host exited', async () => {
    result({ pid: 2_147_483_647, processStart: 'old-birth' });
    state({ supervisorPid: 0, procs: [{ name: 'botmux-plugin-lost', appId: '', pid: process.pid, status: 'online' }] });
    await expect(shutdownPluginSupervisor()).rejects.toThrow('plugin_supervisor_shutdown_incomplete');
    expect(runtime.signal).not.toHaveBeenCalled();
  });
});
