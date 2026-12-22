import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { FileLockTimeoutError } from '../src/utils/file-lock.js';

const control = vi.hoisted(() => ({
  desired: undefined as any,
  journal: undefined as any,
  result: undefined as any,
  operatorRevision: undefined as string | undefined,
  state: undefined as any,
  alive: false,
  runningMode: 'aot' as 'aot' | 'jit' | null,
  targetAot: true,
  activationOwnerStatus: 'active' as 'active' | 'dead' | 'unknown',
  pluginDir: `/tmp/pr5800-handoff-unit-${process.pid}`,
  withLock: vi.fn(),
  write: vi.fn(),
  shutdown: vi.fn(),
  change: vi.fn(),
}));

vi.mock('../src/core/plugins/service-manager.js', () => ({
  withPluginServiceLock: control.withLock,
}));
vi.mock('../src/core/plugins/supervisor-store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/plugins/supervisor-store.js')>(),
  readPluginSupervisorDesired: () => control.desired,
  readPluginSupervisorResult: () => control.result,
  readPluginSupervisorState: () => control.state,
  pluginSupervisorDir: () => control.pluginDir,
}));
vi.mock('../src/core/plugins/supervisor-client.js', () => ({
  changePluginService: control.change,
  pluginSupervisorAlive: () => control.alive,
  shutdownPluginSupervisor: control.shutdown,
}));
vi.mock('../src/core/plugins/standalone-update-journal.js', () => ({
  readStandalonePluginSupervisorSwapJournal: () => control.journal,
  writeStandalonePluginSupervisorSwapJournal: control.write,
  clearStandalonePluginSupervisorSwapJournal: () => { control.journal = undefined; },
  standalonePluginSupervisorSwapOwnerStatus: () => control.activationOwnerStatus,
}));
vi.mock('../src/core/self-spawn.js', () => ({
  isAotBinary: () => control.targetAot,
  isStandaloneBinary: () => true,
  resolveEntrySpawn: vi.fn(),
}));
vi.mock('../src/core/compile-mode.js', () => ({
  readBinaryCompileMode: () => control.runningMode,
  STANDALONE_PLUGIN_SWAP_PREPARED_ENV: 'BOTMUX_STANDALONE_PLUGIN_SWAP_PREPARED',
}));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

import {
  completeStandalonePluginSupervisorSwapAfterInstallProbe,
  prepareStandalonePluginSupervisorSwap,
  runStandalonePluginSupervisorSwapWorker,
} from '../src/core/plugins/standalone-update-handoff.js';
import { resolveEntrySpawn } from '../src/core/self-spawn.js';
import { PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME } from '../src/core/plugins/supervisor-store.js';

const spec = {
  name: 'botmux-plugin-one', appId: '', botIndex: -1,
  external: { command: '/plugin', args: [], cwd: '/', env: {}, autorestart: true },
};

function setDesired(revision: string, running: boolean, intentRevision?: string) {
  control.desired = {
    revision, target: '', services: { one: { spec, running, ...(intentRevision !== undefined ? { intentRevision } : {}) } },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(() => {
  rmSync(control.pluginDir, { recursive: true, force: true });
});

describe('standalone plugin supervisor swap revision boundary', () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    vi.mocked(resolveEntrySpawn).mockReset().mockReturnValue({ command: '/unused-binary', args: ['__plugin-supervisor-swap'] });
    control.result = { revision: 'initial', pid: 123, processStart: 'birth' };
    control.journal = undefined;
    control.operatorRevision = undefined;
    control.state = null;
    control.alive = false;
    control.runningMode = 'aot';
    control.targetAot = true;
    control.activationOwnerStatus = 'active';
    setDesired('initial', true);
    control.write.mockReset().mockImplementation((journal: unknown) => { control.journal = journal; });
    control.change.mockReset().mockResolvedValue(undefined);
    control.withLock.mockReset().mockImplementation(async (fn: () => Promise<unknown>) => {
      const firstCriticalSection = control.withLock.mock.calls.length === 1;
      try {
        return await fn();
      } finally {
        // Model an operator acquiring the real file lock immediately after the
        // prepare critical section releases it, before resume() can run.
        if (firstCriticalSection && control.operatorRevision) {
          setDesired(control.operatorRevision, false, control.operatorRevision);
        }
      }
    });
    control.shutdown.mockReset().mockImplementation(async () => {
      setDesired('handoff-stopped', false, control.desired.services.one.intentRevision);
    });
  });

  it('resumes the captured running service when no newer operator intent exists', async () => {
    const resume = await prepareStandalonePluginSupervisorSwap();
    await resume();
    expect(control.change).toHaveBeenCalledWith('one', 'start', spec, { source: 'swap' });
  });

  it('does not absorb an operator stop written after the prepare lock releases', async () => {
    control.operatorRevision = 'operator-stop';
    const resume = await prepareStandalonePluginSupervisorSwap();
    await resume();
    expect(control.change).not.toHaveBeenCalled();
  });

  it('keeps the same operator fence when shutdown fails after partial stops', async () => {
    control.operatorRevision = 'operator-stop';
    control.shutdown.mockImplementation(async () => {
      setDesired('handoff-partially-stopped', false, control.desired.services.one.intentRevision);
      throw new Error('synthetic shutdown failure');
    });
    await expect(prepareStandalonePluginSupervisorSwap()).rejects.toThrow('synthetic shutdown failure');
    expect(control.change).not.toHaveBeenCalled();
  });

  it('refuses to consume an activation journal while its updater owner is live', async () => {
    control.journal = {
      revision: 'activation', target: '', phase: 'activation',
      owner: { pid: 456, processStart: 'updater-birth' },
      services: { one: { spec, running: true } },
    };
    await expect(prepareStandalonePluginSupervisorSwap()).rejects.toThrow('plugin_supervisor_update_active');
    expect(control.shutdown).not.toHaveBeenCalled();
    expect(control.change).not.toHaveBeenCalled();
    expect(control.journal?.phase).toBe('activation');
  });

  it('adopts an activation journal after its updater owner is confirmed dead', async () => {
    control.activationOwnerStatus = 'dead';
    control.journal = {
      revision: 'activation', target: '', phase: 'activation',
      owner: { pid: 456, processStart: 'updater-birth' },
      services: { one: { spec, running: true } },
    };
    const resume = await prepareStandalonePluginSupervisorSwap();
    await resume();
    expect(control.shutdown).toHaveBeenCalledTimes(1);
    expect(control.change).toHaveBeenCalledWith('one', 'start', spec, { source: 'swap' });
    expect(control.journal).toBeUndefined();
  });

  it('blocks an ordinary resume closure when an updater marks activation before it runs', async () => {
    const resume = await prepareStandalonePluginSupervisorSwap();
    control.journal = {
      ...control.journal, phase: 'activation',
      owner: { pid: 456, processStart: 'updater-birth' },
    };
    await expect(resume()).rejects.toThrow('plugin_supervisor_update_active');
    expect(control.change).not.toHaveBeenCalled();
    expect(control.journal?.phase).toBe('activation');
  });

  it('retries the same owner closure after activation-clear journal write fails once', async () => {
    const resume = await prepareStandalonePluginSupervisorSwap({ activation: true });
    control.write.mockImplementationOnce(() => { throw new Error('synthetic activation-clear write failure'); });
    await expect(resume()).rejects.toThrow('synthetic activation-clear write failure');
    expect(control.journal?.phase).toBe('activation');

    await resume();
    expect(control.change).toHaveBeenCalledTimes(1);
    expect(control.journal).toBeUndefined();
  });

  it('leaves a failed activation resume adoptable by a later recovery attempt', async () => {
    control.change.mockRejectedValueOnce(new Error('synthetic resume failure'));
    const resume = await prepareStandalonePluginSupervisorSwap({ activation: true });
    await expect(resume()).rejects.toThrow('plugin_supervisor_resume_failed');
    expect(control.journal?.phase).toBeUndefined();

    const retry = await prepareStandalonePluginSupervisorSwap();
    await retry();
    expect(control.change).toHaveBeenCalledTimes(2);
    expect(control.journal).toBeUndefined();
  });

  it('lets a late duplicate worker skip an already-replaced same-mode host', async () => {
    control.state = {
      supervisorEntry: process.execPath, supervisorPid: 123,
      supervisorProcessStart: 'birth', procs: [],
    };
    control.alive = true;
    control.runningMode = 'aot';
    control.result.capabilities = [PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME];
    await runStandalonePluginSupervisorSwapWorker();
    expect(control.shutdown).not.toHaveBeenCalled();
    expect(control.change).not.toHaveBeenCalled();
  });

  it.each([
    { runningMode: 'aot' as const, targetAot: true },
    { runningMode: 'jit' as const, targetAot: false },
  ])('replaces a same-$runningMode legacy host that lacks JavaScript runtime capability', async ({ runningMode, targetAot }) => {
    // Legacy state.json has no capability field; its old result.json is the
    // identity-bound protocol evidence used for the upgrade decision.
    control.state = {
      supervisorEntry: process.execPath, supervisorPid: 123,
      supervisorProcessStart: 'birth', procs: [],
    };
    control.alive = true;
    control.runningMode = runningMode;
    control.targetAot = targetAot;
    await runStandalonePluginSupervisorSwapWorker();
    expect(control.shutdown).toHaveBeenCalledTimes(1);
    expect(control.change).toHaveBeenCalledWith('one', 'start', spec, { source: 'swap' });
    expect(control.journal).toBeUndefined();
  });

  it('continues a pending resume on the same-mode host without stopping it again', async () => {
    control.journal = {
      revision: 'original', target: '',
      services: { one: { spec, running: true } },
    };
    setDesired('resumed-on-new-host', true);
    control.state = {
      supervisorEntry: process.execPath, supervisorPid: 123,
      supervisorProcessStart: 'birth', procs: [],
    };
    control.alive = true;
    control.runningMode = 'aot';
    control.result.capabilities = [PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME];
    await runStandalonePluginSupervisorSwapWorker();
    expect(control.shutdown).not.toHaveBeenCalled();
    expect(control.change).toHaveBeenCalledWith('one', 'start', spec, { source: 'swap' });
    expect(control.journal).toBeUndefined();
  });

  it('restores the original journal set after a worker died following a partial stop', async () => {
    control.journal = {
      revision: 'original', target: '',
      services: { one: { spec, running: true } },
    };
    setDesired('partial-stop', false);
    control.shutdown.mockResolvedValue(undefined);
    const resume = await prepareStandalonePluginSupervisorSwap({ requireCompileModeChange: true });
    await resume();
    expect(control.change).toHaveBeenCalledWith('one', 'start', spec, { source: 'swap' });
    expect(control.journal).toBeUndefined();
  });

  it('rebuilds a captured AOT JavaScript launch for an unmarked JIT rollback target', async () => {
    vi.stubEnv('HOME', control.pluginDir);
    const script = '/plugins/one/service.js';
    const aotSpec = {
      ...spec,
      external: {
        ...spec.external,
        command: '/installed/botmux', args: ['__external-service', '--dotenv', script], env: {},
        jsRuntime: {
          resolveOnSpawn: 'javascript' as const, pluginId: 'one', script,
          args: [], baseConfigHash: 'stable',
        },
      },
    };
    control.journal = {
      revision: 'original', target: '',
      services: { one: { spec: aotSpec, running: true } },
    };
    setDesired('partial-stop', false);
    control.runningMode = null;
    const resume = await prepareStandalonePluginSupervisorSwap({ activation: true });
    await resume({ targetCompileMode: 'jit' });
    expect(control.change).toHaveBeenCalledTimes(1);
    const resumed = control.change.mock.calls[0]![2];
    expect(resumed.external.command).toBe(process.execPath);
    expect(resumed.external.args).toEqual([
      '--preload', `${control.pluginDir}/.botmux/plugin-supervisor/service-preload.cjs`, script,
    ]);
    expect(resumed.external.env.BUN_BE_BUN).toBe('1');
    expect(resumed.external.runtime).toBeUndefined();
  });

  it('merges one member operator action without stranding an unrelated member', async () => {
    const alpha = { ...spec, name: 'botmux-plugin-alpha' };
    const beta = { ...spec, name: 'botmux-plugin-beta' };
    control.journal = {
      revision: 'original', target: '',
      services: {
        alpha: { spec: alpha, running: true },
        beta: { spec: beta, running: true },
      },
    };
    control.desired = {
      revision: 'operator-beta', target: 'beta',
      services: {
        alpha: { spec: alpha, running: false },
        beta: { spec: beta, running: true, intentRevision: 'operator-beta' },
      },
    };
    control.shutdown.mockResolvedValue(undefined);
    const resume = await prepareStandalonePluginSupervisorSwap({ requireCompileModeChange: true });
    await resume();
    expect(control.change).toHaveBeenCalledTimes(1);
    expect(control.change).toHaveBeenCalledWith('alpha', 'start', alpha, { source: 'swap' });
    expect(control.journal).toBeUndefined();
  });

  it('retries a real lifecycle lock timeout without losing the pending journal', async () => {
    control.state = {
      supervisorEntry: process.execPath, supervisorPid: 123,
      supervisorProcessStart: 'birth', procs: [],
    };
    control.alive = true;
    control.runningMode = 'jit';
    control.withLock.mockImplementation(async (fn: () => Promise<unknown>) => {
      if (control.withLock.mock.calls.length === 1) {
        throw new FileLockTimeoutError('/plugin-lock', 999, 30_000);
      }
      return fn();
    });
    await runStandalonePluginSupervisorSwapWorker();
    expect(control.shutdown).toHaveBeenCalledTimes(1);
    expect(control.change).toHaveBeenCalledWith('one', 'start', spec, { source: 'swap' });
    expect(control.journal).toBeUndefined();
  });

  it('does not let a pending journal affect a pre-swap candidate at another pathname', async () => {
    control.journal = { revision: 'pending', target: '', services: {} };
    control.state = { supervisorEntry: '/installed/botmux', supervisorPid: 123, procs: [] };
    control.alive = true;
    control.runningMode = 'jit';
    vi.stubEnv('BOTMUX_INSTALL_PROBE', '1');
    await completeStandalonePluginSupervisorSwapAfterInstallProbe();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps a prepared synchronous updater from spawning a duplicate rollback racer', async () => {
    control.journal = { revision: 'pending', target: '', services: {} };
    control.state = { supervisorEntry: process.execPath, supervisorPid: 0, procs: [] };
    control.alive = false;
    vi.stubEnv('BOTMUX_INSTALL_PROBE', '1');
    vi.stubEnv('BOTMUX_STANDALONE_PLUGIN_SWAP_PREPARED', '1');
    await completeStandalonePluginSupervisorSwapAfterInstallProbe();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('detaches a pending old-updater retry without propagating probe markers', async () => {
    control.journal = { revision: 'pending', target: '', services: {} };
    control.state = { supervisorEntry: process.execPath, supervisorPid: 0, procs: [] };
    control.alive = false;
    vi.stubEnv('BOTMUX_INSTALL_PROBE', '1');
    vi.stubEnv('BOTMUX_STANDALONE_PLUGIN_SWAP_PREPARED', undefined);
    const child: any = {
      once: vi.fn((event: string, callback: () => void) => {
        if (event === 'spawn') queueMicrotask(callback);
        return child;
      }),
      unref: vi.fn(),
    };
    vi.mocked(spawn).mockReturnValue(child);
    await completeStandalonePluginSupervisorSwapAfterInstallProbe();
    expect(resolveEntrySpawn).toHaveBeenCalledWith('plugin-supervisor-swap', expect.any(String));
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(child.unref).toHaveBeenCalledTimes(1);
    const options = vi.mocked(spawn).mock.calls[0]![2] as any;
    expect(options.detached).toBe(true);
    expect(options.env.BOTMUX_INSTALL_PROBE).toBeUndefined();
    expect(options.env.BOTMUX_STANDALONE_PLUGIN_SWAP_PREPARED).toBeUndefined();
  });
});
