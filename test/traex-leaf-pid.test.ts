import { spawn } from 'node:child_process';
import { describe, it, expect, vi } from 'vitest';
import { isNonInteractiveTraexArgv, snapshotChildPids } from '../src/core/session-discovery.js';
import { findTraexLeafPid, isTraexProcess, resolveTraexOwnershipPid, scheduleTraexLeafPidResolve } from '../src/core/traex-leaf-pid.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { traexHistorySidIsOwned } from '../src/services/traex-transcript.js';

// Launch chain measured on a real network-policy sandbox (unshare + slirp4netns
// + bwrap, fake `traex` leaf), with the OSC relay (1) and session-scope sh (2)
// in front of it as a tmux pane has them.
const NETWORK_SANDBOX_TREE: Record<number, number[]> = {
  1: [2], 2: [3], 3: [4], 4: [5], 5: [6], 6: [7], 7: [8], 8: [9], 9: [10],
};
const NETWORK_SANDBOX_COMMS: Record<number, string> = {
  1: 'node', 2: 'sh', 3: 'node', 4: 'unshare', 5: 'node', 6: 'sh', 7: 'sh', 8: 'bwrap', 9: 'bwrap', 10: 'traex',
};
const probesFor = (tree: Record<number, number[]>, comms: Record<number, string>) => ({
  childrenOf: (pid: number) => tree[pid] ?? [],
  commOf: (pid: number) => comms[pid],
  cmdlineOf: () => [],
  isZombie: () => false,
  processStartOf: (pid: number) => comms[pid] ? `birth-${pid}` : undefined,
});

function makeScheduler() {
  const queue: Array<() => void> = [];
  return {
    schedule: (fn: () => void) => { queue.push(fn); },
    runAll: (max = 10_000) => { let n = 0; while (queue.length && n++ < max) queue.shift()!(); return n; },
    pending: () => queue.length,
  };
}

describe('findTraexLeafPid', () => {
  it('reaches traex below the full network-policy sandbox chain', () => {
    expect(findTraexLeafPid(1, probesFor(NETWORK_SANDBOX_TREE, NETWORK_SANDBOX_COMMS))).toBe(10);
  });

  it('returns null while the launcher has not forked traex yet', () => {
    const tree = { ...NETWORK_SANDBOX_TREE, 9: [] };
    expect(findTraexLeafPid(1, probesFor(tree, NETWORK_SANDBOX_COMMS))).toBeNull();
  });

  it('skips a startup mcp probe and selects the interactive sibling', () => {
    const probes = {
      ...probesFor({ 1: [2, 3] }, { 1: 'sh', 2: 'traex', 3: 'traex' }),
      cmdlineOf: (pid: number) => pid === 2
        ? ['traex', 'mcp', 'get', 'figma', '--json'] : ['traex'],
    };
    expect(findTraexLeafPid(1, probes)).toBe(3);
  });

  it('waits when only a metadata probe or zombie is present', () => {
    const probes = {
      ...probesFor({ 1: [2, 3] }, { 1: 'sh', 2: 'traex', 3: 'traex' }),
      cmdlineOf: (pid: number) => pid === 2 ? ['traex', '--version'] : ['traex'],
      isZombie: (pid: number) => pid === 3,
    };
    expect(findTraexLeafPid(1, probes)).toBeNull();
  });
});

describe('isNonInteractiveTraexArgv', () => {
  it.each([
    'mcp', 'exec', 'login', 'app-server', '--help', '--version', '--acp',
    'debug', 'models', 'release-notes', 'connector', 'acp', 'remote-control',
    'sandbox', 'worktree-apply', 'backend', 'dashboard', 'apply', 'a', 'archive',
    'queue', 'delete', 'unarchive', 'exec-server', 'migrate', 'migrate-rollouts',
  ])('rejects %s probes', command => {
    expect(isNonInteractiveTraexArgv(['traex', command])).toBe(true);
  });

  it.each([
    [], ['traex'], ['traex', '-m', 'mcp'], ['traex', '-c', 'model="mcp"'],
    ['traex', '--', 'mcp'], ['traex', 'resume', 'thread-id', 'mcp'],
    ['traex', 'fork', 'thread-id', 'exec'],
    ['traex', '--worktree', '--worktree-base', 'mcp'],
    ['traex', '--worktree=mcp', 'review'],
    ['traex', '--session-id', 'review'], ['traex', '--session-id=review'],
    ['traex', '--worktree', 'mcp'], ['traex', '--resume', 'mcp'],
    ['traex', '--image', 'first.png', 'mcp'],
    ['traex', '--disabled-tool', 'mcp'],
    ['traex', '--unknown-option', 'debug'],
  ].map(argv => ({ argv })))('preserves interactive arguments $argv', ({ argv }) => {
    expect(isNonInteractiveTraexArgv(argv)).toBe(false);
  });

  it('still recognises a noninteractive command after a known boolean option', () => {
    expect(isNonInteractiveTraexArgv(['traex', '--no-alt-screen', 'debug', 'models'])).toBe(true);
  });

  it.each([
    ['traex', '--worktree-base', 'mcp', '--help'],
    ['traex', '--session-id', 'review', '--version'],
  ].map(argv => ({ argv })))('recognises a noninteractive flag after a known TRAE value option: $argv', ({ argv }) => {
    expect(isNonInteractiveTraexArgv(argv)).toBe(true);
  });
});

describe('resolveTraexOwnershipPid', () => {
  const probes = probesFor(NETWORK_SANDBOX_TREE, NETWORK_SANDBOX_COMMS);

  it('leaves the candidate alone outside launcher shapes', () => {
    expect(resolveTraexOwnershipPid(3, false, probes)).toBe(3);
  });

  it('descends from a wired launch layer to the leaf', () => {
    // The scope payload (the runner) is what the layer unwrap binds first.
    expect(resolveTraexOwnershipPid(3, true, probes)).toBe(10);
  });

  it('keeps a candidate that already is the TRAE process', () => {
    const tree = { ...NETWORK_SANDBOX_TREE, 10: [11] };
    const comms = { ...NETWORK_SANDBOX_COMMS, 11: 'traex' };
    expect(resolveTraexOwnershipPid(10, true, probesFor(tree, comms))).toBe(10);
  });

  it('fails closed to the candidate while the leaf is missing', () => {
    const tree = { ...NETWORK_SANDBOX_TREE, 9: [] };
    expect(resolveTraexOwnershipPid(3, true, probesFor(tree, NETWORK_SANDBOX_COMMS))).toBe(3);
  });
});

describe('scheduleTraexLeafPidResolve', () => {
  it('restores the original PID when a shell probe exits and the shell execs the TUI', () => {
    // macOS may not expose exact argv: the short-lived mcp probe initially has
    // the same comm as the TUI, but must not own the session after it exits.
    const scheduler = makeScheduler();
    const backend = {};
    const tree: Record<number, number[]> = { 1: [2] };
    const comms: Record<number, string> = { 1: 'sh', 2: 'traex' };
    const applyRealPid = vi.fn();
    scheduleTraexLeafPidResolve(1, {
      getBackend: () => backend, getChildPid: () => 1, applyRealPid,
      schedule: scheduler.schedule, probes: probesFor(tree, comms),
    });
    scheduler.runAll(1);
    expect(applyRealPid).toHaveBeenCalledExactlyOnceWith(2);
    expect(scheduler.pending()).toBe(1);
    delete comms[2];
    tree[1] = [];
    comms[1] = 'traex';
    scheduler.runAll();
    expect(applyRealPid.mock.calls.map(([pid]) => pid)).toEqual([2, 1]);
    expect(scheduler.pending()).toBe(0);
  });

  it('replaces an exited probe with the later interactive child of a persistent wrapper', () => {
    const scheduler = makeScheduler();
    const backend = {};
    const tree: Record<number, number[]> = { 1: [2] };
    const comms: Record<number, string> = { 1: 'node', 2: 'traex' };
    const applyRealPid = vi.fn();
    scheduleTraexLeafPidResolve(1, {
      getBackend: () => backend, getChildPid: () => 1, applyRealPid,
      schedule: scheduler.schedule, probes: probesFor(tree, comms),
    });
    scheduler.runAll(1);
    delete comms[2];
    tree[1] = [3];
    comms[3] = 'traex';
    scheduler.runAll();
    expect(applyRealPid.mock.calls.map(([pid]) => pid)).toEqual([2, 3]);
    expect(scheduler.pending()).toBe(0);
  });

  it('replaces an unreaped zombie probe with the live interactive sibling', () => {
    const scheduler = makeScheduler();
    const backend = {};
    const tree: Record<number, number[]> = { 1: [2] };
    const comms: Record<number, string> = { 1: 'node', 2: 'traex' };
    const zombies = new Set<number>();
    const applyRealPid = vi.fn();
    scheduleTraexLeafPidResolve(1, {
      getBackend: () => backend, getChildPid: () => 1, applyRealPid,
      schedule: scheduler.schedule,
      probes: { ...probesFor(tree, comms), isZombie: pid => zombies.has(pid) },
    });
    scheduler.runAll(1);
    expect(applyRealPid).toHaveBeenCalledExactlyOnceWith(2);

    // A zombie remains in the process table with its original comm until the
    // wrapper reaps it. It must not hide the live TUI from liveness discovery.
    zombies.add(2);
    tree[1] = [2, 3];
    comms[3] = 'traex';
    scheduler.runAll();
    expect(applyRealPid.mock.calls.map(([pid]) => pid)).toEqual([2, 3]);
    expect(scheduler.pending()).toBe(0);
  });

  it('reopens discovery when the applied helper PID is reused by a foreign traex', () => {
    const scheduler = makeScheduler();
    const backend = {};
    const tree: Record<number, number[]> = { 1: [2] };
    const comms: Record<number, string> = { 1: 'node', 2: 'traex' };
    const starts: Record<number, string | undefined> = { 1: 'birth-root', 2: 'birth-helper' };
    const applyRealPid = vi.fn();
    scheduleTraexLeafPidResolve(1, {
      getBackend: () => backend, getChildPid: () => 1, applyRealPid,
      schedule: scheduler.schedule,
      probes: { ...probesFor(tree, comms), processStartOf: pid => starts[pid] },
    });
    scheduler.runAll(1);
    expect(applyRealPid).toHaveBeenCalledExactlyOnceWith(2);

    // PID 2 now belongs to another session's live TRAE. The real TUI is PID 3
    // under our launcher; the reused foreign PID is outside that process tree.
    starts[2] = 'birth-foreign';
    tree[1] = [3];
    comms[3] = 'traex';
    starts[3] = 'birth-owned-tui';
    scheduler.runAll();
    expect(applyRealPid.mock.calls.map(([pid]) => pid)).toEqual([2, 3]);
    expect(scheduler.pending()).toBe(0);
  });

  it('leaves an already interactive root in place when it has traex children', () => {
    const scheduler = makeScheduler();
    const backend = {};
    const applyRealPid = vi.fn();
    scheduleTraexLeafPidResolve(1, {
      getBackend: () => backend, getChildPid: () => 1, applyRealPid,
      schedule: scheduler.schedule,
      probes: probesFor({ 1: [2] }, { 1: 'traex', 2: 'traex' }),
    });
    scheduler.runAll();
    expect(applyRealPid).not.toHaveBeenCalled();
    expect(scheduler.pending()).toBe(0);
  });

  it('still binds a leaf the launcher forks after a slow (network) setup', () => {
    // The network runner may wait ~10s for its namespace and ~10s for its
    // link before bwrap even starts; model a leaf that appears 25s in.
    const scheduler = makeScheduler();
    const backend = {};
    const tree: Record<number, number[]> = { ...NETWORK_SANDBOX_TREE, 9: [] };
    let elapsedMs = 0;
    const applyRealPid = vi.fn();
    scheduleTraexLeafPidResolve(1, {
      getBackend: () => backend,
      getChildPid: () => 1,
      applyRealPid,
      schedule: (fn, ms) => scheduler.schedule(() => {
        elapsedMs += ms;
        if (elapsedMs >= 25_000) tree[9] = [10];
        fn();
      }),
      probes: probesFor(tree, NETWORK_SANDBOX_COMMS),
    });
    scheduler.runAll();
    expect(applyRealPid).toHaveBeenCalledExactlyOnceWith(10);
    expect(scheduler.pending()).toBe(0);
  });

  it('stops once the backend that started it is replaced', () => {
    const scheduler = makeScheduler();
    let backend: object = {};
    const applyRealPid = vi.fn();
    scheduleTraexLeafPidResolve(1, {
      getBackend: () => backend,
      getChildPid: () => 1,
      applyRealPid,
      schedule: fn => scheduler.schedule(fn),
      probes: probesFor({ ...NETWORK_SANDBOX_TREE, 9: [] }, NETWORK_SANDBOX_COMMS),
    });
    scheduler.runAll(3);
    backend = {};
    scheduler.runAll();
    expect(applyRealPid).not.toHaveBeenCalled();
    expect(scheduler.pending()).toBe(0);
  });
});

describe('snapshotChildPids', () => {
  it('answers child lookups from one read of the real process table', async () => {
    const child = spawn('/bin/sh', ['-c', 'sleep 30 & wait'], { stdio: 'ignore' });
    let grandchildren: number[] = [];
    try {
      for (let i = 0; i < 50 && grandchildren.length === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        grandchildren = snapshotChildPids()(child.pid!);
      }
      expect(grandchildren).toHaveLength(1);
      const snapshot = snapshotChildPids();
      expect(snapshot(process.pid)).toContain(child.pid);
      expect(snapshot(grandchildren[0]!)).toEqual([]);
    } finally {
      // Only the processes this test spawned: the sh and its one sleep.
      for (const pid of grandchildren) { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
      child.kill('SIGKILL');
    }
  });
});

describe('worker currentTraexObservedPid', () => {
  // A launch layer wired as backend.cliPid (the leaf not bound yet, or a scope
  // payload binding that landed first) must not be trusted as the TRAE pid the
  // ownership gate reads.
  const probes = probesFor(NETWORK_SANDBOX_TREE, NETWORK_SANDBOX_COMMS);
  const load = (cliPid: number, launcherActive: boolean) => loadWorkerFunction<() => number | undefined>('currentTraexObservedPid', {
    backend: { cliPid, getChildPid: () => 2 },
    lastSpawnTraexLauncherActive: launcherActive,
    lastSpawnTraexAppliedProcess: undefined,
    readAttestedProcessStartIdentity: () => undefined,
    codexAdoptPendingPid: undefined,
    resolveTraexOwnershipPid: (pid: number, active: boolean) => resolveTraexOwnershipPid(pid, active, probes),
    isTraexProcess: (pid: number) => isTraexProcess(pid, probes.commOf, probes.isZombie),
  });

  it('descends from a wired launch layer to the leaf', () => {
    expect(load(3, true)()).toBe(10);
  });

  it('returns the wired pid unchanged outside launcher shapes', () => {
    expect(load(3, false)()).toBe(3);
  });

  it('does not let an exited wired helper shadow the actual pane process', () => {
    const liveProbes = probesFor({}, { 1: 'traex' });
    const observed = loadWorkerFunction<() => number | undefined>('currentTraexObservedPid', {
      backend: { cliPid: 2, getChildPid: () => 1 },
      lastSpawnTraexLauncherActive: true,
      lastSpawnTraexAppliedProcess: undefined,
      readAttestedProcessStartIdentity: () => undefined,
      codexAdoptPendingPid: undefined,
      resolveTraexOwnershipPid: (pid: number, active: boolean) => resolveTraexOwnershipPid(pid, active, liveProbes),
      isTraexProcess: (pid: number) => isTraexProcess(pid, liveProbes.commOf, liveProbes.isZombie),
    });
    expect(observed()).toBe(1);
  });

  it('uses the stable pane when getChildPid aliases the stale wired helper', () => {
    const liveProbes = probesFor({}, { 1: 'traex' });
    const observed = loadWorkerFunction<() => number | undefined>('currentTraexObservedPid', {
      backend: { cliPid: 2, getChildPid: () => 2, getStablePanePid: () => 1 },
      lastSpawnTraexLauncherActive: true,
      lastSpawnTraexAppliedProcess: undefined,
      readAttestedProcessStartIdentity: () => undefined,
      codexAdoptPendingPid: undefined,
      resolveTraexOwnershipPid: (pid: number, active: boolean) => resolveTraexOwnershipPid(pid, active, liveProbes),
      isTraexProcess: (pid: number) => isTraexProcess(pid, liveProbes.commOf, liveProbes.isZombie),
    });
    expect(observed()).toBe(1);
  });

  it('falls back from an unreaped wired probe to its live interactive sibling', () => {
    const liveProbes = {
      ...probesFor({ 1: [2, 3] }, { 1: 'node', 2: 'traex', 3: 'traex' }),
      isZombie: (pid: number) => pid === 2,
    };
    const observed = loadWorkerFunction<() => number | undefined>('currentTraexObservedPid', {
      backend: { cliPid: 2, getChildPid: () => 1 },
      lastSpawnTraexLauncherActive: true,
      lastSpawnTraexAppliedProcess: undefined,
      readAttestedProcessStartIdentity: () => undefined,
      codexAdoptPendingPid: undefined,
      resolveTraexOwnershipPid: (pid: number, active: boolean) => resolveTraexOwnershipPid(pid, active, liveProbes),
      isTraexProcess: (pid: number) => isTraexProcess(pid, liveProbes.commOf, liveProbes.isZombie),
    });
    expect(observed()).toBe(3);
  });

  it('rejects a foreign rollout when the wired helper PID has a different birth', () => {
    const starts: Record<number, string> = { 1: 'birth-root', 2: 'birth-foreign', 3: 'birth-owned' };
    const liveProbes = {
      ...probesFor({ 1: [3] }, { 1: 'node', 2: 'traex', 3: 'traex' }),
      processStartOf: (pid: number) => starts[pid],
    };
    const scope: Record<string, any> = {
      backend: { cliPid: 2, getChildPid: () => 2, getStablePanePid: () => 1 },
      lastSpawnTraexLauncherActive: true,
      lastSpawnTraexAppliedProcess: { pid: 2, procStart: 'birth-helper' },
      readAttestedProcessStartIdentity: (pid: number) => starts[pid],
      codexAdoptPendingPid: undefined,
      resolveTraexOwnershipPid: (pid: number, active: boolean) => resolveTraexOwnershipPid(pid, active, liveProbes),
      isTraexProcess: (pid: number) => isTraexProcess(pid, liveProbes.commOf, liveProbes.isZombie),
    };
    scope.currentTraexObservedPid = loadWorkerFunction<() => number | undefined>('currentTraexObservedPid', scope);
    expect(scope.currentTraexObservedPid()).toBe(3);

    const owned = loadWorkerFunction<(sessionId: string) => boolean>('traexHistorySidOwnedByCurrentPid', {
      ...scope,
      adapterInputHandle: () => ({}), traexTerminalSessionIsBound: () => false,
      findTraexRolloutSetByPid: (pid: number) => pid === 2 ? new Set(['foreign'])
        : pid === 3 ? new Set(['owned']) : undefined,
      traexHistorySidIsOwned, noteTraexProcessFileSource: vi.fn(), log: vi.fn(),
    });
    expect(owned('foreign')).toBe(false);
    expect(owned('owned')).toBe(true);
  });
});

describe('worker TRAE rollout discovery', () => {
  function harness(overrides: Record<string, any> = {}) {
    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'traex', adoptMode: false }, backend: {},
      lastSpawnEffectiveResume: false,
      structuredBridgeIs: (id: string) => id === 'traex',
      codexBridgeRolloutPath: undefined, traexBridgePidProbeLastMs: 0,
      TRAEX_BRIDGE_PID_PROBE_INTERVAL_MS: 2000,
      currentTraexObservedPid: vi.fn(() => 10),
      traexSessionIdFromRolloutPath: () => 'native_current',
      findTraexRolloutByPid: vi.fn(), noteTraexProcessFileSource: vi.fn(), persistCliSessionId: vi.fn(),
      log: vi.fn(),
      codexBridgeAttach: vi.fn(), codexBridgePendingSessionId: undefined,
      codexBridgeNotifyCliSessionId: vi.fn(), ...overrides,
    };
    return { scope, poll: loadWorkerFunction<() => void>('maybeFollowTraexSessionRotationViaPid', scope) };
  }

  it('attaches the lazily opened first rollout of a spawned CLI without a submit session id', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const { scope, poll } = harness();
      poll();
      expect(scope.persistCliSessionId).not.toHaveBeenCalled();
      scope.findTraexRolloutByPid.mockReturnValue({ path: '/owned.jsonl', cliSessionId: 'native_owned' });
      vi.advanceTimersByTime(2000);
      poll();
      expect(scope.findTraexRolloutByPid).toHaveBeenLastCalledWith(10, undefined);
      expect(scope.persistCliSessionId).toHaveBeenCalledExactlyOnceWith('native_owned');
      expect(scope.codexBridgeNotifyCliSessionId).toHaveBeenCalledExactlyOnceWith('native_owned');
    } finally { vi.useRealTimers(); }
  });

  it('keeps its existing binding until a different owned rollout appears', () => {
    const { scope, poll } = harness({ codexBridgeRolloutPath: '/current.jsonl' });
    scope.findTraexRolloutByPid.mockReturnValue({ path: '/current.jsonl', cliSessionId: 'native_current' });
    poll();
    expect(scope.findTraexRolloutByPid).toHaveBeenCalledWith(10, 'native_current');
    expect(scope.codexBridgeNotifyCliSessionId).not.toHaveBeenCalled();
  });

  it('binds a resumed CLI through its owned rollout and the history-safe baseline', () => {
    const { scope, poll } = harness({ lastSpawnEffectiveResume: true });
    scope.findTraexRolloutByPid.mockReturnValue({ path: '/owned.jsonl', cliSessionId: 'native_owned' });
    poll();
    expect(scope.codexBridgeAttach).toHaveBeenCalledExactlyOnceWith('/owned.jsonl', 'baseline-existing');
    expect(scope.codexBridgeNotifyCliSessionId).not.toHaveBeenCalled();
  });

  it.each(['no-pid', 'other-cli'] as const)('does not discover from an unowned process (%s)', reason => {
    const { scope, poll } = harness(reason === 'no-pid'
      ? { currentTraexObservedPid: () => undefined }
      : { structuredBridgeIs: () => false });
    poll();
    expect(scope.findTraexRolloutByPid).not.toHaveBeenCalled();
    expect(scope.codexBridgeNotifyCliSessionId).not.toHaveBeenCalled();
  });
});
