import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { cliAdapterBindsOwnershipPid } from '../src/adapters/cli/ownership-pid.js';
import { unwrapBotmuxLaunchLayers } from '../src/core/launch-layers.js';
import { isProgramStatusRelayArgv } from '../src/core/program-status-relay-launch.js';
import {
  CODEX_LEAF_SEARCH_DEPTH,
  cliIdForComm,
  createElapsedDeadline,
  findLaunchedCliPid,
  isNonInteractiveCodexArgv,
  scheduleWrapperRealCliPid,
} from '../src/core/session-discovery.js';
import {
  isTraexProcess,
  resolveTraexOwnershipPid,
  scheduleTraexLeafPidResolve,
  type TraexLeafProbes,
} from '../src/core/traex-leaf-pid.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { isObserveBackend } from '../src/adapters/backend/types.js';
import {
  acquireTraexRuntimeLease,
  acquireTraexRuntimeOccupancy,
  acquireTraexRuntimePeerLease,
  traexLaunchUsesSharedRuntimeGate,
} from '../src/services/traex-runtime-gate.js';
import { TraexRuntimeViewerBlockedError } from '../src/core/traex-runtime-exit.js';
import { abandonTraexRuntime, readTraexRuntimeOccupants, type TraexReleaseFence } from '../src/services/traex-runtime-registry.js';
import * as fileLocks from '../src/utils/file-flock.js';
import * as processIdentity from '../src/utils/process-identity.js';
import * as processAlive from '../src/utils/process-alive.js';
import * as atomicWrite from '../src/utils/atomic-write.js';

const ROOT = 100;
const LEAF = 200;
const WORK_DIR = '/synthetic-traex-adversarial';

// The existing tests' schedule(fn, ms) interface, with one-tick stepping so
// lifecycle changes can be placed BETWEEN callbacks, without real timers.
function makeManualTimers() {
  let now = 0;
  let sequence = 0;
  const queue: Array<{ fn: () => void; at: number; sequence: number }> = [];
  return {
    now: () => now,
    pending: () => queue.length,
    schedule: (fn: () => void, ms = 0) => {
      queue.push({ fn, at: now + ms, sequence: sequence++ });
    },
    runNext: () => {
      queue.sort((a, b) => a.at - b.at || a.sequence - b.sequence);
      const task = queue.shift();
      if (!task) throw new Error('No synthetic callback is queued');
      now = task.at;
      task.fn();
    },
  };
}

type ManualTimers = ReturnType<typeof makeManualTimers>;

function drain(timers: ManualTimers) {
  for (let n = 0; timers.pending() && n < 1_000; n++) {
    // No invented assignment failures and no swallowed production exceptions.
    timers.runNext();
  }
  expect(timers.pending()).toBe(0);
}

function makeBackend(aliasChildPid = false) {
  const backend = {
    cliPid: ROOT,
    cliCwd: WORK_DIR,
    getChildPid: () => aliasChildPid ? backend.cliPid : ROOT,
  };
  return backend;
}

function makeProcessTable(descendantComm = 'traex') {
  const table = {
    visible: false,
    rootComm: 'node',
    childrenOf: vi.fn((pid: number) =>
      table.visible && pid === ROOT ? [LEAF] : []),
    commOf: vi.fn((pid: number): string | undefined =>
      pid === ROOT ? table.rootComm : pid === LEAF ? descendantComm : undefined),
  };
  return table;
}

function traexProbesFor(table: ReturnType<typeof makeProcessTable>): TraexLeafProbes {
  return {
    childrenOf: table.childrenOf,
    commOf: table.commOf,
    cmdlineOf: () => [],
    isZombie: () => false,
    processStartOf: (pid: number) => table.commOf(pid) ? `birth-${pid}` : undefined,
  };
}

// As in find-launched-cli-pid.test.ts, evaluate the ACTUAL worker wiring,
// including its synchronous and late-PID kick sites. Importing worker.ts
// itself would start IPC. These delimiters locate code, not assert its content.
const workerSource = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
const wiringStart = workerSource.indexOf('const applyResolvedCliPid =');
const wiringEnd = workerSource.indexOf('// Bridge fallback: claude-code only.', wiringStart);
if (wiringStart < 0 || wiringEnd < wiringStart) {
  throw new Error('Cannot locate the worker launcher-wiring harness boundary');
}
const workerWiring = transpileModule(
  '{\n' + workerSource.slice(wiringStart, wiringEnd)
  + '\nthis.__launcherFunctions = { startTraexLauncherPidResolve };\n}',
  { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.None } },
).outputText;

function makeWorkerFixture(options: {
  late?: boolean;
  aliasChildPid?: boolean;
  descendantComm?: string;
} = {}) {
  const timers = makeManualTimers();
  const table = makeProcessTable(options.descendantComm);
  const originalBackend = makeBackend(options.aliasChildPid);
  const probes = traexProbesFor(table);
  // All configuration and initial publications here are synthetic. The
  // spawn's initial marker/attestation code is outside the sliced wiring.
  const scope: Record<string, any> = {
    cfg: { cliId: 'traex', wrapperCli: '', workingDir: WORK_DIR },
    backend: originalBackend,
    cliPid: options.late ? null : ROOT,
    launchPanePid: options.late ? null : ROOT,
    initialLaunchLayers: undefined,
    bridgeCliPid: ROOT,
    cliSpawnGeneration: 1,
    spawnGeneration: 1,
    deferredNativeRelayOwnership: undefined,
    relayMayFrontPane: false,
    launchedLayerCount: 0,
    expectsNativeRelay: false,
    deferInitialRelayOwnership: () => false,
    writeStartupPidMarker: vi.fn(),
    claudeDataDir: undefined,
    sandboxRequested: false,
    credentialOnlyBwrap: false,
    scopePayloadLauncherActive: false,
    programStatusRelayLaunched: false,
    effectiveBackendType: 'tmux',
    actuallyReattachedPersistent: false,
    lastSpawnOuterBwrapActive: false,
    lastSpawnTraexLauncherActive: false,
    lastSpawnTraexAppliedProcess: undefined,
    readProcessStartIdentity: (pid: number) => table.commOf(pid) ? `birth-${pid}` : undefined,
    readAttestedProcessStartIdentity: (pid: number) => scope.readProcessStartIdentity(pid),
    lastSpawnCodexLauncherActive: false,
    lastSpawnCodexLauncherPid: undefined,
    lastSpawnCodexExecutable: undefined,
    codexOwnershipAttestationPending: false,
    FIRST_PROMPT_HARD_TIMEOUT_MS: 60_000,
    CODEX_LEAF_SEARCH_DEPTH,
    cliIdForComm,
    isNonInteractiveCodexArgv,
    cliAdapterBindsOwnershipPid,
    scheduleWrapperRealCliPid,
    createElapsedDeadline: (maxElapsedMs: number | undefined) =>
      createElapsedDeadline(maxElapsedMs, timers.now),
    // Inject every process-table boundary; none may inspect the host's PIDs.
    readComm: table.commOf,
    getChildPids: table.childrenOf,
    readCmdline: () => [],
    isZombieProcess: () => false,
    snapshotChildPids: () => table.childrenOf,
    findLaunchedCliPid: (
      pid: number,
      cliId: Parameters<typeof findLaunchedCliPid>[1],
      depth: number,
    ) => findLaunchedCliPid(pid, cliId, depth, {
      ...probes, cmdlineOf: () => [], isZombie: () => false,
    }),
    sessionScopePayloadPid: (pid: number) => pid,
    isProgramStatusRelayArgv,
    resolveTraexOwnershipPid: (pid: number, active: boolean) =>
      resolveTraexOwnershipPid(pid, active, probes),
    scheduleTraexLeafPidResolve: (
      pid: number,
      deps: Parameters<typeof scheduleTraexLeafPidResolve>[1],
    ) => scheduleTraexLeafPidResolve(pid, { ...deps, probes }),
    unwrapBotmuxLaunchLayers: (pid: number, opts: { relay: boolean }) =>
      unwrapBotmuxLaunchLayers(pid, {
        ...opts,
        probes: {
          readCmdline: () => [],
          childrenOf: table.childrenOf,
          commOf: table.commOf,
          isZombie: () => false,
          scopePayloadOf: (candidate: number) => candidate,
        },
      }),
    publishLocalProcessAttestation: vi.fn((_pid: number) => true),
    // The PR's shared-cache lease is attached from the same ownership rewiring
    // this harness slices; the real closure lives outside the sliced boundary.
    attachTraexLeaseCli: vi.fn((_pid: number) => {}),
    observeCursorCliSessionId: vi.fn(),
    observeAntigravityCliSessionId: vi.fn(),
    observeZcodeCliSessionId: vi.fn(),
    process: { env: {} },
    cliPidMarker: undefined,
    setTimeout: timers.schedule,
    log: vi.fn(),
  };
  scope.unwrapLaunchLayers = (pid: number) => scope.unwrapBotmuxLaunchLayers(pid, { relay: false });
  // Use the existing worker-function harness for the worker's real named leaf
  // functions rather than substitute implementations, even though this fixture
  // selects TRAE and should not enter the Codex branch.
  scope.codexProcessIsNativeLeaf = loadWorkerFunction<(pid: number, filter?: string) => boolean>(
    'codexProcessIsNativeLeaf', scope,
  );
  scope.resolveCodexOwnershipPid = loadWorkerFunction<
    (pid: number, active: boolean, filter?: string) => number
  >('resolveCodexOwnershipPid', scope);
  runInNewContext(workerWiring, scope);
  return {
    timers,
    table,
    scope,
    originalBackend,
    startAnotherTraexResolver: () => {
      scope.__launcherFunctions.startTraexLauncherPidResolve(ROOT);
    },
  };
}

describe('TRAE launcher adversarial lifecycle probes', () => {
  it('public retry ignores a queued callback after the runtime object is replaced, even with the same root PID', () => {
    const timers = makeManualTimers();
    const table = makeProcessTable();
    table.visible = true;
    let current = makeBackend();
    const retired = current;
    const apply = vi.fn();
    scheduleTraexLeafPidResolve(ROOT, {
      getBackend: () => current,
      getChildPid: () => current.getChildPid(),
      applyRealPid: apply,
      schedule: timers.schedule,
      probes: traexProbesFor(table),
    });
    current = makeBackend();
    drain(timers);
    expect(current).not.toBe(retired);
    expect(current.cliPid).toBe(ROOT);
    expect(retired.cliPid).toBe(ROOT);
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'worker late-PID callback cannot mutate a replacement runtime (aliased child=%s)',
    aliasChildPid => {
      const fixture = makeWorkerFixture({ late: true, aliasChildPid });
      expect(fixture.timers.pending()).toBeGreaterThan(0);
      const replacement = makeBackend(aliasChildPid);
      fixture.scope.backend = replacement;
      fixture.scope.cliSpawnGeneration++;
      fixture.table.visible = true;

      // Minimal sequence: A queues initial PID discovery -> replace A with B
      // (same reported root, new generation) -> expose A's descendant -> tick.
      // Invariant: a retired spawn must not bind or publish ANY PID for B.
      drain(fixture.timers);
      expect(fixture.scope.backend).toBe(replacement);
      expect(replacement.cliPid).toBe(ROOT);
      expect(replacement.cliCwd).toBe(WORK_DIR);
      expect(fixture.scope.bridgeCliPid).toBe(ROOT);
      expect(fixture.originalBackend.cliPid).toBe(ROOT);
      expect(fixture.scope.publishLocalProcessAttestation).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'worker preserves attestation-before-capability ordering on a real false publication result (aliased child=%s)',
    aliasChildPid => {
      const fixture = makeWorkerFixture({ aliasChildPid });
      const scope = fixture.scope;
      const fault = new Error('synthetic capability-file publication failure');
      const trace: string[] = [];
      const priorCapability = { token: 'synthetic-prior-token', turnId: 'synthetic-turn' };
      Object.assign(scope, {
        codexRpcEngine: undefined,
        codexAppEngineIdentity: undefined,
        codexAppRunnerProcessIdentity: undefined,
        lastInitConfig: { cliId: 'traex' },
        cliAdapter: undefined,
        traexInstallAtSpawn: undefined,
        currentCliCredentialIsolated: false,
        readProcessStartIdentity: vi.fn((pid: number) => `synthetic-birth-${pid}`),
        readRunningExeIdentity: vi.fn(() => undefined),
        isTraexProcess: (pid: number) => isTraexProcess(pid, fixture.table.commOf, () => false),
        send: vi.fn((_message: unknown) => { trace.push('attestation'); }),
        currentBotmuxTurnId: 'synthetic-turn',
        currentBotmuxDispatchAttempt: 1,
        currentBotmuxLinkRefMode: undefined,
        activeTurnAuthority: {
          identity: () => ({ turnId: 'synthetic-turn', dispatchAttempt: 1 }),
          speakers: () => [],
        },
        parseDaemonIpcPort: () => undefined,
        randomBytes: () => ({ toString: () => 'synthetic-new-token' }),
        sandboxPolicyCapability: 'synthetic-policy-token',
        sandboxRelayCapability: priorCapability,
        sandboxRelayOutbox: '/synthetic-origin-outbox',
        readIsolationOriginChannelId: undefined,
        RELAY_ORIGIN_CAPABILITY_BASENAME: 'synthetic-capability.json',
        sessionId: 'synthetic-session',
        join,
        // This is the external IO boundary. Both production publication
        // functions below remain real code; no file is created or accessed.
        replaceManagedOriginCapabilityFile: vi.fn(() => {
          trace.push('capability-write-failed');
          throw fault;
        }),
        completeManagedTurnOriginRevocation: vi.fn(() => {
          trace.push('revocation');
        }),
        writeCliPidMarker: vi.fn(),
      });
      scope.publishSandboxRelayCapability = vi.fn(loadWorkerFunction<
        (opts?: { failClosed?: boolean }) => boolean
      >('publishSandboxRelayCapability', scope));
      scope.publishLocalProcessAttestation = vi.fn(loadWorkerFunction<
        (pid?: number, enginePid?: number) => boolean
      >('publishLocalProcessAttestation', scope));
      fixture.table.visible = true;

      // Real contract: PID attestation is sent before capability publication;
      // an IO failure invokes revocation and returns false (not a cwd throw).
      // That boolean is NOT an IPC-attestation failure. Neither this function
      // nor the TRAE callback documents a retry guarantee, so none is invented
      // here. The assertions allow retries but do not require or forbid them.
      drain(fixture.timers);
      const attempts = scope.publishLocalProcessAttestation.mock.calls.length;
      expect(attempts).toBeGreaterThan(0);
      expect(fixture.originalBackend.cliPid).toBe(LEAF);
      expect(fixture.originalBackend.cliCwd).toBe(WORK_DIR);
      expect(scope.bridgeCliPid).toBe(LEAF);
      expect(scope.publishLocalProcessAttestation.mock.calls).toEqual(
        Array.from({ length: attempts }, () => [LEAF]),
      );
      expect(scope.publishLocalProcessAttestation.mock.results).toEqual(
        Array.from({ length: attempts }, () => ({ type: 'return', value: false })),
      );
      expect(scope.send.mock.calls).toHaveLength(attempts);
      for (const [message] of scope.send.mock.calls) {
        expect(message).toMatchObject({
          type: 'local_process_attestation',
          cliPid: LEAF,
          cliSpawnGeneration: 1,
          cliProcStart: `synthetic-birth-${LEAF}`,
        });
      }
      expect(scope.publishSandboxRelayCapability.mock.results).toEqual(
        Array.from({ length: attempts }, () => ({ type: 'return', value: false })),
      );
      expect(scope.completeManagedTurnOriginRevocation).toHaveBeenCalledWith(
        priorCapability, 'synthetic-turn', 1,
      );
      expect(scope.writeCliPidMarker).not.toHaveBeenCalled();
      expect(trace).toEqual(Array.from({ length: attempts }, () => [
        'attestation', 'capability-write-failed', 'revocation',
      ]).flat());
    },
  );

  it('two worker timer callbacks crossing completion do not resurrect or republish the completed runtime', () => {
    const fixture = makeWorkerFixture();
    fixture.startAnotherTraexResolver();
    expect(fixture.timers.pending()).toBe(2);
    fixture.table.visible = true;
    let completedBackend: unknown;
    let probesAtCompletion = -1;
    fixture.scope.publishLocalProcessAttestation.mockImplementationOnce((_pid: number) => {
      completedBackend = fixture.scope.backend;
      probesAtCompletion = fixture.table.childrenOf.mock.calls.length;
      // Completion occurs at the end of the first real worker callback. The
      // second callback, already queued for the same timestamp, runs afterward.
      fixture.scope.backend = null;
      fixture.scope.cliSpawnGeneration++;
      return true;
    });

    fixture.timers.runNext();
    expect(completedBackend).toBe(fixture.originalBackend);
    expect(fixture.originalBackend.cliPid).toBe(LEAF);
    expect(fixture.scope.backend).toBeNull();
    const completedBridge = fixture.scope.bridgeCliPid;
    fixture.timers.runNext();
    // The TRAE resolver keeps a bounded post-selection liveness watch after a
    // successful bind so a short-lived startup probe that matched the CLI comm
    // can be replaced once it exits. The first resolver therefore arms one more
    // tick; completion above nulled the backend and bumped the generation, so
    // that watch tick must be fenced before any process probe or republish.
    expect(fixture.timers.pending()).toBe(1);
    fixture.timers.runNext();
    expect(fixture.timers.pending()).toBe(0);
    expect(fixture.scope.backend).toBeNull();
    expect(fixture.scope.bridgeCliPid).toBe(completedBridge);
    expect(fixture.table.childrenOf.mock.calls.length).toBe(probesAtCompletion);
    expect(fixture.scope.publishLocalProcessAttestation.mock.calls).toEqual([[LEAF]]);
  });

  it.each(['traex', 'traex-helper'])(
    'public retry keeps an exec-changing root rather than its %s descendant',
    descendantComm => {
      const timers = makeManualTimers();
      const table = makeProcessTable(descendantComm);
      const backend = makeBackend();
      const apply = vi.fn();
      scheduleTraexLeafPidResolve(ROOT, {
        getBackend: () => backend,
        getChildPid: () => backend.getChildPid(),
        applyRealPid: apply,
        schedule: timers.schedule,
        probes: traexProbesFor(table),
      });
      timers.runNext(); // node root, no native descendant yet; retry is queued
      expect(timers.pending()).toBeGreaterThan(0);
      table.rootComm = 'traex';
      table.visible = true;
      table.childrenOf.mockClear();
      const probes = traexProbesFor(table);

      // Minimal sequence: node root queues retry -> same PID execs TRAE ->
      // an identically/near-named descendant appears -> queued callback fires.
      // Invariant: the owned native root wins; no descendant traversal/binding.
      expect(resolveTraexOwnershipPid(ROOT, true, probes)).toBe(ROOT);
      drain(timers);
      expect(table.childrenOf).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(backend.cliPid).toBe(ROOT);
    },
  );

  it.each([false, true])(
    'worker preserves the root when it execs TRAE before discovery resumes (late PID=%s)',
    late => {
      const fixture = makeWorkerFixture({ late });
      fixture.table.rootComm = 'traex';
      fixture.table.visible = true;
      fixture.table.childrenOf.mockClear();
      drain(fixture.timers);
      expect(fixture.originalBackend.cliPid).toBe(ROOT);
      expect(fixture.scope.bridgeCliPid).toBe(ROOT);
      expect(fixture.table.childrenOf).not.toHaveBeenCalled();
      expect(fixture.scope.publishLocalProcessAttestation.mock.calls.every(
        ([pid]: [number]) => pid === ROOT,
      )).toBe(true);
    },
  );

  it('public ownership resolution rechecks an owned root that execs during the child-table walk', () => {
    const table = makeProcessTable();
    table.visible = true;
    table.childrenOf.mockImplementation((pid: number) => {
      if (pid !== ROOT) return [];
      // The OS process can exec independently while a synchronous JS probe is
      // running. This transition is INSIDE discovery, not between timer ticks.
      table.rootComm = 'traex';
      return [LEAF]; // an exact-name TRAE descendant/subagent is now observable
    });
    const resolved = resolveTraexOwnershipPid(ROOT, true, traexProbesFor(table));
    expect(table.rootComm).toBe('traex');
    // Minimal sequence: read root=node -> probe children -> root execs TRAE ->
    // find descendant=TRAE. Invariant: root identity must be revalidated before
    // selecting a descendant; the session's native root remains the owner.
    expect(resolved).toBe(ROOT);
  });

  it('public retry cannot bind a descendant after the root execs inside its probe walk', () => {
    const timers = makeManualTimers();
    const table = makeProcessTable();
    const backend = makeBackend();
    table.visible = true;
    table.childrenOf.mockImplementation((pid: number) => {
      if (pid !== ROOT) return [];
      table.rootComm = 'traex';
      return [LEAF];
    });
    const apply = vi.fn((pid: number) => { backend.cliPid = pid; });
    scheduleTraexLeafPidResolve(ROOT, {
      getBackend: () => backend,
      getChildPid: () => backend.getChildPid(),
      applyRealPid: apply,
      schedule: timers.schedule,
      probes: traexProbesFor(table),
    });
    drain(timers);
    expect(table.rootComm).toBe('traex');
    expect(backend.cliPid).toBe(ROOT);
    // Keeping the existing binding or explicitly reaffirming ROOT are both
    // valid; publishing LEAF after the root became TRAE is not.
    expect(apply.mock.calls.every(([pid]) => pid === ROOT)).toBe(true);
  });

  it('worker retry does not publish a TRAE descendant when its root execs during discovery', () => {
    const fixture = makeWorkerFixture();
    fixture.table.visible = true;
    fixture.table.childrenOf.mockImplementation((pid: number) => {
      if (pid !== ROOT) return [];
      fixture.table.rootComm = 'traex';
      return [LEAF];
    });
    drain(fixture.timers);
    expect(fixture.table.rootComm).toBe('traex');
    expect(fixture.originalBackend.cliPid).toBe(ROOT);
    expect(fixture.scope.bridgeCliPid).toBe(ROOT);
    expect(fixture.scope.publishLocalProcessAttestation.mock.calls.every(
      ([pid]: [number]) => pid === ROOT,
    )).toBe(true);
  });
});

describe('TraeX lease lifecycle', () => {
  it('does not resolve a standalone executable for an explicitly wrapped adoption', async () => {
    const resolveEntry = vi.fn(() => { throw new Error('wrapper exclusion must precede executable resolution'); });
    const register = loadWorkerFunction<(cfg: any) => Promise<unknown>>('registerAdoptedTraexRuntime', {
      traexLaunchUsesSharedRuntimeGate,
      resolveCommandEntry: resolveEntry,
    });
    await expect(register({ adoptMode: true, cliId: 'traex', wrapperCli: 'gateway traex' })).resolves.toBeUndefined();
    expect(resolveEntry).not.toHaveBeenCalled();
  });

  it('does not register opaque adopted launchers as unknown native occupants', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'traex-adopt-launcher-'));
    try {
      const entry = join(dir, 'traex');
      writeFileSync(entry, '#!/bin/sh\nexec ./native-cli "$@"\n');
      const acquire = vi.fn(() => { throw new Error('opaque launcher must not reserve native occupancy'); });
      const register = loadWorkerFunction<(cfg: any) => Promise<unknown>>('registerAdoptedTraexRuntime', {
        traexLaunchUsesSharedRuntimeGate,
        resolveCommandEntry: (path: string) => path,
        resolveCommandReal: (path: string) => path,
        releaseDirForExecutable: (path: string) => `${path}/..`,
        resolveTraexChildHome: () => dir,
        botInjectedEnv: () => ({}),
        isTraexProcess: () => false,
        readProcessStartIdentity: () => undefined,
        daemonBirthIdentity: () => ({ daemonPid: process.ppid }),
        acquireTraexRuntimeOccupancy: acquire,
      });
      await expect(register({ adoptMode: true, cliId: 'traex', cliPathOverride: entry })).resolves.toBeUndefined();
      expect(acquire).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function leaseHarness(lease: any) {
    const scope: Record<string, any> = {
      traexRuntimeLeaseContext: undefined,
      traexSpawnLeaseContext: undefined,
      traexLeaseSettlements: new Set(),
      pendingTraexSpawnAbandon: undefined,
      log: vi.fn(),
    };
    scope.stopTraexLeaseHeartbeat = loadWorkerFunction('stopTraexLeaseHeartbeat', scope);
    scope.startTraexSpawnLeaseHeartbeat = loadWorkerFunction('startTraexSpawnLeaseHeartbeat', scope);
    scope.settleTraexSpawnLease = loadWorkerFunction('settleTraexSpawnLease', scope);
    const create = loadWorkerFunction<(lease: any) => any>('createTraexSpawnLeaseContext', scope);
    const context = create(lease);
    scope.traexRuntimeLeaseContext = context;
    scope.traexSpawnLeaseContext = context;
    scope.pendingTraexSpawnAbandon = context.abandon;
    return { scope, context };
  }

  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  // Attach a plain rejection observer before driving the rejection. Besides
  // preventing an unhandled rejection, this works on Bun where creating an
  // expect(...).rejects matcher for an already-pending fake-timer operation can
  // itself wait indefinitely. A fulfilled operation still fails this observer.
  function observeRejection(promise: Promise<unknown>, message: string): Promise<void> {
    return promise.then(
      () => { throw new Error(`expected rejection containing: ${message}`); },
      error => {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(message);
      },
    );
  }

  // Vitest's async timer helpers drain the whole microtask queue, while the
  // Bun shim drains one turn. Pump explicit turns at each observation point so
  // these tests assert the same production state on both runners.
  async function flushMicrotasks(turns = 32): Promise<void> {
    for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
  }
  async function advanceTimersAndFlush(ms: number): Promise<void> {
    // Bun advances its clock BEFORE flushing promises already queued by the
    // operation under test. Flush first so a backoff scheduled by those
    // promises is visible to this advance, then flush its continuation too.
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(ms);
    await flushMicrotasks();
  }
  async function pumpTimersAndFlush(ms: number, step = 50): Promise<void> {
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      await advanceTimersAndFlush(Math.min(step, ms - elapsed));
    }
  }

  function pendingHashHarness(platform: 'linux' | 'darwin' = 'linux') {
    const hash = deferred<{ comboKey: string } | undefined>();
    const events: string[] = [];
    let persistedPid: number | undefined;
    const lease = {
      occupancyOnly: true,
      snapshot: { snapshot: false, traexPath: '/synthetic/traex', comboKey: '' },
      markUnknown: vi.fn(async (pid: number, _birth?: string) => {
        persistedPid = pid;
        events.push(`unknown:${pid}`);
      }),
      markRunning: vi.fn(async (pid: number, _birth?: string, _identity?: unknown) => {
        persistedPid = pid;
        events.push(`running:${pid}`);
      }),
      release: vi.fn(async (fence?: TraexReleaseFence) => {
        if (fence?.isCurrent?.() === false) throw new Error('attachment changed');
        events.push(`release:${persistedPid ?? 'missing'}`);
        fence?.onReleased?.();
      }),
      abandon: vi.fn(async () => { events.push('abandon'); }),
      heartbeat: vi.fn(async () => {}),
    };
    const { scope, context } = leaseHarness(lease);
    Object.assign(scope, {
      traexRpcLeaseContext: undefined,
      traexContentKeyInFlight: new Map(),
      readProcessStartIdentity: (pid: number) => `birth-${pid}`,
      isTraexProcess: () => true,
      captureRunningContentKey: vi.fn(() => hash.promise),
      process: { platform },
      localTraexSpawnAbandon: context.abandon,
      clearLocalTraexSpawnAbandon: () => { scope.pendingTraexSpawnAbandon = undefined; },
    });
    scope.settleTraexRpcLease = loadWorkerFunction('settleTraexRpcLease', scope);
    const shutdown = loadWorkerFunction<() => Promise<void>>('settleTraexLeasesForShutdown', scope);
    const attach = loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope);
    return { scope, context, lease, hash, events, shutdown, attach, persistedPid: () => persistedPid };
  }

  // Real gate lease + real registry files, but synthetic process liveness and
  // controllable lock acquisition. Nothing consults or signals host processes.
  async function persistedLeaseHarness(options: { noInitialPid?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'traex-settlement-review-'));
    const alive = new Set([100, 200, 300, 901, 902, 903]);
    const unreadableBirth = new Set<number>();
    const locks = vi.spyOn(fileLocks, 'withExclusiveFileLock').mockImplementation(
      async (_path, _timeout, fn) => ({ acquired: true, value: fn() }),
    );
    const asyncLocks = vi.spyOn(fileLocks, 'withExclusiveFileLockAsync').mockImplementation(
      async (_path, _timeout, fn) => ({ acquired: true, value: await fn() }),
    );
    const birth = vi.spyOn(processIdentity, 'readProcessStartIdentity')
      .mockImplementation(pid => alive.has(pid) && !unreadableBirth.has(pid) ? `birth-${pid}` : undefined);
    const boot = vi.spyOn(processIdentity, 'readLinuxBootIdentity').mockReturnValue('probe-boot');
    const zombie = vi.spyOn(processIdentity, 'isLinuxZombie').mockReturnValue(false);
    const liveness = vi.spyOn(processAlive, 'pidNotProvablyGone').mockImplementation(pid => alive.has(pid));
    const cleanup = () => {
      for (const spy of [locks, asyncLocks, birth, boot, zombie, liveness]) spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    };
    try {
      const acquired = await acquireTraexRuntimeOccupancy({
        traeHome: dir, releaseDir: dir, workerPid: 901, workerStart: 'birth-901',
        daemonPid: 902, daemonStart: 'birth-902',
        ...(options.noInitialPid ? {} : { cliPid: 100, cliStart: 'birth-100' }),
        existingRuntime: true,
      });
      if (acquired.kind !== 'granted') throw new Error(`fixture acquisition: ${acquired.kind}`);
      const h = pendingHashHarness();
      // The extracted callback takes its lease from this exact context.
      h.context.lease = acquired.lease;
      return {
        ...h, realLease: acquired.lease, alive, unreadableBirth, locks, asyncLocks, dir, cleanup,
        rows: () => readTraexRuntimeOccupants(acquired.lease.domain)!,
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  it.each(['linux', 'darwin'] as const)(
    'shutdown flushes the unknown PID without waiting for pending content capture (%s)',
    async platform => {
      vi.useFakeTimers();
      try {
        const h = pendingHashHarness(platform);
        const pidWrite = deferred();
        const persist = h.lease.markUnknown.getMockImplementation()!;
        h.lease.markUnknown.mockImplementation(async (pid, birth) => {
          await pidWrite.promise;
          await persist(pid, birth);
        });
        h.attach(123);
        let finished = false;
        const shutdown = h.shutdown().then(() => { finished = true; });
        await flushMicrotasks();
        expect(finished).toBe(false);
        expect(h.lease.release).not.toHaveBeenCalled();
        expect(h.lease.markRunning).not.toHaveBeenCalled();

        pidWrite.resolve();
        await flushMicrotasks();
        expect(finished).toBe(true);
        await shutdown;
        expect(h.events).toEqual(['unknown:123', 'release:123']);
        expect(h.scope.traexContentKeyInFlight.size).toBe(1);
        expect(h.context.settled).toBe(true);
        expect(h.lease.abandon).not.toHaveBeenCalled();

        h.hash.resolve({ comboKey: 'late-proof' });
        await advanceTimersAndFlush(20_000);
        expect(h.scope.traexContentKeyInFlight.size).toBe(0);
        expect(h.lease.markRunning).not.toHaveBeenCalled();
        expect(h.lease.release).toHaveBeenCalledTimes(1);
        expect(h.lease.heartbeat).not.toHaveBeenCalled();
      } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it('persists a content proof arriving during a pending release and retries with it', async () => {
    // P2 regression: the capture subscriber must not drop the proof just because
    // settlement has started. The late write extends the chain, the drain
    // snapshot fence goes stale, the in-flight release aborts, and the 5s
    // retry drains the content write before releasing the current generation.
    vi.useFakeTimers();
    try {
      const h = pendingHashHarness();
      const attemptCommit = deferred();
      let firstFence: TraexReleaseFence | undefined;
      h.lease.release.mockImplementationOnce(async (fence?: TraexReleaseFence) => {
        firstFence = fence;
        await attemptCommit.promise;
        if (fence?.isCurrent?.() === false) throw new Error('attachment changed');
        fence?.onReleased?.();
      });
      h.attach(123);
      const settling = h.scope.settleTraexSpawnLease(h.context);
      const rejection = observeRejection(settling, 'attachment changed');
      await flushMicrotasks();
      expect(h.lease.markUnknown).toHaveBeenCalledExactlyOnceWith(123, 'birth-123');
      expect(h.lease.release).toHaveBeenCalledTimes(1);
      expect(firstFence?.isCurrent?.()).toBe(true);

      // Content hash completes while the first release is still in flight.
      h.hash.resolve({ comboKey: 'proof-during-release' });
      await flushMicrotasks();
      expect(h.lease.markRunning).toHaveBeenCalledExactlyOnceWith(
        123, 'birth-123', { comboKey: 'proof-during-release' },
      );
      // Extending the write chain invalidates the drain snapshot fence.
      expect(firstFence?.isCurrent?.()).toBe(false);

      attemptCommit.resolve();
      await rejection;
      expect(h.context.settled).toBe(false);
      expect(h.context.attachmentsRetired).not.toBe(true);

      // The scheduled retry drains the content write and releases once.
      await advanceTimersAndFlush(5_000);
      expect(h.events).toEqual(['unknown:123', 'running:123', 'release:123']);
      expect(h.lease.release).toHaveBeenCalledTimes(2);
      expect(h.context.settled).toBe(true);
      expect(h.context.attachmentsRetired).toBe(true);
      await advanceTimersAndFlush(20_000);
      expect(h.lease.release).toHaveBeenCalledTimes(2);
      expect(h.lease.heartbeat).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not abandon an attached runtime when spawn cancellation arrives during hashing', async () => {
    vi.useFakeTimers();
    try {
      const h = pendingHashHarness();
      h.attach(123);
      await h.context.abandon(); // the spawn catch's pre-exec cancellation path
      await h.context.attachWriteChain;
      expect(h.persistedPid()).toBe(123);
      expect(h.lease.abandon).not.toHaveBeenCalled();
      expect(h.lease.release).not.toHaveBeenCalled();
      expect(h.scope.pendingTraexSpawnAbandon).toBeUndefined();
      expect(h.context.settled).toBe(false);
      h.hash.resolve({ comboKey: 'proof-after-cancellation' });
      await flushMicrotasks();
      expect(h.lease.markRunning).toHaveBeenCalledExactlyOnceWith(
        123, 'birth-123', { comboKey: 'proof-after-cancellation' },
      );
      await h.shutdown();
      expect(h.lease.release).toHaveBeenCalledTimes(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('coalesces shutdown and a release retry while a late backfill write is pending', async () => {
    vi.useFakeTimers();
    try {
      const h = pendingHashHarness();
      const firstRelease = deferred();
      const backfillWrite = deferred();
      h.lease.release.mockImplementationOnce(() => firstRelease.promise);
      h.lease.markRunning.mockImplementation(async () => { await backfillWrite.promise; });
      h.attach(123);
      const failed = h.scope.settleTraexSpawnLease(h.context);
      const rejection = observeRejection(failed, 'release EIO');
      await flushMicrotasks();
      expect(h.persistedPid()).toBe(123);
      firstRelease.reject(new Error('release EIO'));
      await rejection;
      expect(h.context.settled).toBe(false);

      // Completion in the retry gap is admitted, and shutdown then waits for
      // that write. The scheduled retry must join, not release concurrently.
      h.hash.resolve({ comboKey: 'late-proof' });
      await flushMicrotasks();
      expect(h.lease.markRunning).toHaveBeenCalledTimes(1);
      const shutdown = h.shutdown();
      await advanceTimersAndFlush(5_000);
      expect(h.lease.release).toHaveBeenCalledTimes(1);
      expect(h.context.settled).toBe(false);
      backfillWrite.resolve();
      await flushMicrotasks();
      await shutdown;
      expect(h.lease.release).toHaveBeenCalledTimes(2);
      expect(h.context.settled).toBe(true);
      await advanceTimersAndFlush(20_000);
      expect(h.lease.release).toHaveBeenCalledTimes(2);
      expect(h.lease.heartbeat).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not release a stale persisted PID when the new PID write fails during close', async () => {
    vi.useFakeTimers();
    try {
      const h = pendingHashHarness();
      // A launcher was persisted, but a later live leaf supersedes it.
      await h.lease.markUnknown(100, 'birth-100');
      h.lease.markUnknown.mockRejectedValueOnce(new Error('PID write EIO'));
      const releasedPids: Array<number | undefined> = [];
      h.lease.release.mockImplementation(async () => { releasedPids.push(h.persistedPid()); });
      h.attach(200);
      await h.shutdown();
      await flushMicrotasks();
      expect(h.context.cliPid).toBe(200);
      expect(releasedPids).not.toContain(100);
      expect(h.context.settled && h.persistedPid() !== 200).toBe(false);
      // Once the transient fault clears, a retry must persist the selected
      // leaf before releasing, not simply swallow the old rejected promise.
      await advanceTimersAndFlush(5_000);
      expect(h.persistedPid()).toBe(200);
      expect(releasedPids).toEqual([200]);
      expect(h.context.settled).toBe(true);
      h.hash.resolve({ comboKey: 'late-proof' });
      await flushMicrotasks();
      expect(h.lease.markRunning).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('flushes a late ownership attachment accepted during settlement before releasing', async () => {
    vi.useFakeTimers();
    try {
      const h = pendingHashHarness();
      const firstWrite = deferred();
      const secondWrite = deferred();
      const persist = h.lease.markUnknown.getMockImplementation()!;
      h.lease.markUnknown.mockImplementation(async (pid, birth) => {
        await (pid === 100 ? firstWrite.promise : secondWrite.promise);
        await persist(pid, birth);
      });
      h.attach(100);
      await flushMicrotasks();
      const settling = h.scope.settleTraexSpawnLease(h.context);
      h.attach(200); // e.g. a queued leaf resolver before the backend is replaced
      firstWrite.resolve();
      await flushMicrotasks();
      expect(h.persistedPid()).toBe(100);
      expect(h.context.cliPid).toBe(200);
      expect(h.lease.release).not.toHaveBeenCalled();
      secondWrite.resolve();
      await flushMicrotasks();
      await settling;
      expect(h.events).toEqual(['unknown:100', 'unknown:200', 'release:200']);
      expect(h.context.settled).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('invalidates a pending release when a newer attachment arrives and retries its durable PID', async () => {
    vi.useFakeTimers();
    try {
      const h = pendingHashHarness();
      const attemptCommit = deferred();
      let firstFence: TraexReleaseFence | undefined;
      h.lease.release.mockImplementationOnce(async fence => {
        firstFence = fence;
        await attemptCommit.promise;
        if (fence?.isCurrent?.() === false) throw new Error('attachment changed');
        fence?.onReleased?.();
      });
      h.attach(100);
      const settling = h.scope.settleTraexSpawnLease(h.context);
      const rejection = observeRejection(settling, 'attachment changed');
      await flushMicrotasks();
      expect(firstFence?.isCurrent?.()).toBe(true);
      h.attach(200);
      await flushMicrotasks();
      expect(firstFence?.isCurrent?.()).toBe(false);
      expect(h.persistedPid()).toBe(200);
      attemptCommit.resolve();
      await rejection;
      expect(h.context.settled).toBe(false);
      expect(h.context.attachmentsRetired).not.toBe(true);

      await advanceTimersAndFlush(5_000);
      expect(h.events).toEqual(['unknown:100', 'unknown:200', 'release:200']);
      expect(h.lease.release).toHaveBeenCalledTimes(2);
      expect(h.context.settled).toBe(true);
      expect(h.context.attachmentsRetired).toBe(true);
      await advanceTimersAndFlush(20_000);
      expect(h.lease.release).toHaveBeenCalledTimes(2);
      expect(h.lease.heartbeat).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('retires attachment callbacks at removal commit before the release promise returns', async () => {
    vi.useFakeTimers();
    try {
      const h = pendingHashHarness();
      const returnFromRelease = deferred();
      h.lease.release.mockImplementation(async fence => {
        expect(fence?.isCurrent?.()).toBe(true);
        fence?.onReleased?.();
        await returnFromRelease.promise;
      });
      h.attach(100);
      const settling = h.scope.settleTraexSpawnLease(h.context);
      await flushMicrotasks();
      expect(h.context.attachmentsRetired).toBe(true);
      expect(h.context.settled).toBe(false);
      const committedTail = h.context.attachWriteChain;
      h.attach(200);
      h.hash.resolve({ comboKey: 'proof-after-commit' });
      await flushMicrotasks();
      expect(h.context.cliPid).toBe(100);
      expect(h.context.attachWriteChain).toBe(committedTail);
      expect(h.lease.markUnknown).toHaveBeenCalledExactlyOnceWith(100, 'birth-100');
      expect(h.lease.markRunning).not.toHaveBeenCalled();
      expect(h.scope.captureRunningContentKey).toHaveBeenCalledTimes(1);
      returnFromRelease.resolve();
      await settling;
      expect(h.context.settled).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('drains a successful replacement instead of replaying a superseded failed PID write', async () => {
    vi.useFakeTimers();
    try {
      const h = pendingHashHarness();
      const oldWrite = deferred();
      h.lease.markUnknown.mockImplementationOnce(() => oldWrite.promise);
      h.attach(100);
      await flushMicrotasks();
      const settling = h.scope.settleTraexSpawnLease(h.context);
      h.attach(200);
      oldWrite.reject(new Error('old PID write EIO'));
      await settling;
      await advanceTimersAndFlush(20_000);
      expect(h.persistedPid()).toBe(200);
      expect(h.lease.markUnknown).toHaveBeenCalledTimes(2);
      expect(h.events).toEqual(['unknown:200', 'release:200']);
      expect(h.lease.release).toHaveBeenCalledTimes(1);
      expect(h.context.settled).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('checks a replacement attachment inside the real registry release lock and retries it', async () => {
    vi.useFakeTimers();
    let h: Awaited<ReturnType<typeof persistedLeaseHarness>> | undefined;
    try {
      h = await persistedLeaseHarness();
      h.attach(100);
      await h.context.attachWriteChain;
      h.alive.delete(100);
      const enterLock = deferred();
      const waitingForLock = deferred();
      h.asyncLocks.mockImplementationOnce(async (_path, _timeout, fn) => {
        waitingForLock.resolve();
        await enterLock.promise;
        return { acquired: true, value: await fn() };
      });
      const settling = h.scope.settleTraexSpawnLease(h.context);
      const outcome = settling.then(
        () => ({ kind: 'resolved' }),
        (error: unknown) => ({ kind: 'rejected', error }),
      );
      await waitingForLock.promise;
      h.attach(200);
      await h.context.attachWriteChain;
      // Both old and new PIDs are dead now: only the in-lock revision fence,
      // not liveness refusal, can stop this obsolete release.
      h.alive.delete(200);
      enterLock.resolve();
      await advanceTimersAndFlush(100);
      expect(await outcome).toMatchObject({
        kind: 'rejected', error: expect.objectContaining({ message: expect.stringContaining('attachment changed') }),
      });
      expect(h.rows().find(row => row.occupantId === h!.realLease.occupantId)?.cliPid).toBe(200);
      expect(h.context.attachmentsRetired).not.toBe(true);
      await advanceTimersAndFlush(5_000);
      expect(h.rows()).toEqual([]);
      expect(h.context.settled).toBe(true);
      expect(h.context.attachmentsRetired).toBe(true);
    } finally {
      h?.cleanup();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(['unknown', 'known'] as const)(
    'does not release the old PID after a %s-content attachment times out acquiring its write lock',
    async content => {
      vi.useFakeTimers();
      let h: Awaited<ReturnType<typeof persistedLeaseHarness>> | undefined;
      try {
        h = await persistedLeaseHarness();
        if (content === 'known') {
          await h.realLease.markRunning(100, 'birth-100', { comboKey: 'known', validateContent: () => true });
          expect(h.realLease.snapshot.comboKey).toBe('known');
        }
        h.alive.delete(100);
        h.locks.mockResolvedValueOnce({ acquired: false, reason: 'timeout' });
        h.attach(200);
        const shutdown = h.shutdown();
        await advanceTimersAndFlush(3_000);
        await shutdown;
        // The replacement remains alive. A successful Promise<void> from the
        // lease must not hide the registry's false/no-write outcome.
        expect({
          selectedPid: h.context.cliPid,
          selectedPidAlive: h.alive.has(h.context.cliPid),
          settled: h.context.settled,
          attachmentsRetired: h.context.attachmentsRetired === true,
        }).toEqual({
          selectedPid: 200, selectedPidAlive: true, settled: false, attachmentsRetired: false,
        });
        expect(h.rows().some(row => row.occupantId === h!.realLease.occupantId)).toBe(true);
        await advanceTimersAndFlush(5_000);
        expect(h.rows().find(row => row.occupantId === h!.realLease.occupantId)?.cliPid).toBe(200);
        expect(h.context.attachmentsRetired).not.toBe(true);
      } finally {
        h?.cleanup();
        vi.clearAllTimers();
        vi.useRealTimers();
      }
    },
  );

  it('recovers a one-shot mirror failure without losing the PID needed for retry', async () => {
    vi.useFakeTimers();
    let h: Awaited<ReturnType<typeof persistedLeaseHarness>> | undefined;
    let mirrorFailure: { mockRestore(): void } | undefined;
    try {
      h = await persistedLeaseHarness();
      // Keep a second occupant so release writes (rather than unlinks) the
      // mirror, making that persistence step independently faultable.
      const other = await acquireTraexRuntimeOccupancy({
        traeHome: h.dir, releaseDir: h.dir, workerPid: 903, workerStart: 'birth-903',
        daemonPid: 902, daemonStart: 'birth-902', cliPid: 300, cliStart: 'birth-300',
        existingRuntime: true,
      });
      expect(other.kind).toBe('granted');
      h.attach(100);
      await h.context.attachWriteChain;
      h.alive.delete(100);
      const actualWrite = atomicWrite.atomicWriteFileSync;
      const mirrorPath = h.realLease.domain.legacyRegistryPath;
      const mirrorFailed = deferred();
      let failOnce = true;
      mirrorFailure = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
        if (path === mirrorPath && failOnce) {
          failOnce = false;
          mirrorFailed.resolve();
          throw new Error('one-shot mirror EIO');
        }
        return actualWrite(path, data, options);
      });
      const settling = h.scope.settleTraexSpawnLease(h.context).catch(() => {});
      await mirrorFailed.promise;
      expect(h.context.attachmentsRetired).not.toBe(true);
      const retained = h.rows().find(row => row.occupantId === h!.realLease.occupantId);
      if (retained) expect(retained).toMatchObject({ cliPid: 100, cliStart: 'birth-100' });
      // Run both the lease's internal backoff and worker's scheduled retry.
      await pumpTimersAndFlush(10_000);
      await settling;
      expect(h.rows().find(row => row.occupantId === h!.realLease.occupantId)).toBeUndefined();
      expect(h.context.settled).toBe(true);
      expect(h.context.attachmentsRetired).toBe(true);
      expect(h.rows()).toHaveLength(1);
    } finally {
      mirrorFailure?.mockRestore();
      h?.cleanup();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('keeps the legacy blocker when primary removal fails and a late live attachment is accepted', async () => {
    vi.useFakeTimers();
    let h: Awaited<ReturnType<typeof persistedLeaseHarness>> | undefined;
    let primaryFailure: { mockRestore(): void } | undefined;
    try {
      h = await persistedLeaseHarness();
      h.attach(100);
      await h.context.attachWriteChain;
      h.alive.delete(100);
      const { registryPath, legacyRegistryPath } = h.realLease.domain;
      const occupantId = h.realLease.occupantId;
      const actualWrite = atomicWrite.atomicWriteFileSync;
      let failOnce = true;
      primaryFailure = vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
        if (path === registryPath && failOnce
          && !JSON.parse(String(data)).occupants.some((row: { occupantId: string }) => row.occupantId === occupantId)) {
          failOnce = false;
          throw new Error('one-shot primary removal EIO');
        }
        return actualWrite(path, data, options);
      });
      await expect(h.scope.settleTraexSpawnLease(h.context)).rejects.toThrow('primary removal EIO');
      expect(h.context.attachmentsRetired).not.toBe(true);
      h.attach(200);
      await h.context.attachWriteChain;
      expect(h.context.settled).toBe(false);
      expect(h.rows().find(row => row.occupantId === occupantId)?.cliPid).toBe(200);
      const mirrored = existsSync(legacyRegistryPath)
        ? JSON.parse(readFileSync(legacyRegistryPath, 'utf8')).occupants
          .some((row: { occupantId: string }) => row.occupantId === `.botmux-relocated:${occupantId}`)
        : false;
      // A failed transaction must not expose an empty legacy domain during
      // the retry delay while this accepted writer is still alive.
      expect({ selectedPid: h.context.cliPid, selectedPidAlive: h.alive.has(200), mirrored })
        .toEqual({ selectedPid: 200, selectedPidAlive: true, mirrored: true });
    } finally {
      primaryFailure?.mockRestore();
      h?.cleanup();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('persists a queued attachment with an unreadable birth but keeps its live PID occupying', async () => {
    vi.useFakeTimers();
    let h: Awaited<ReturnType<typeof persistedLeaseHarness>> | undefined;
    try {
      h = await persistedLeaseHarness({ noInitialPid: true });
      h.scope.readProcessStartIdentity = processIdentity.readProcessStartIdentity;
      const precedingWrite = deferred();
      h.context.attachWriteChain = precedingWrite.promise;
      h.attach(100);
      h.unreadableBirth.add(100); // indistinguishable from exit until kill(0)
      precedingWrite.resolve();
      await h.context.attachWriteChain;
      expect(h.rows().find(row => row.occupantId === h!.realLease.occupantId)).toMatchObject({
        cliPid: 100, cliStart: 'birth-100',
      });
      const settling = h.scope.settleTraexSpawnLease(h.context);
      const rejection = observeRejection(settling, 'lease retained for retry');
      await pumpTimersAndFlush(1_500);
      await rejection;
      expect(h.context.settled).toBe(false);
      expect(h.context.attachmentsRetired).not.toBe(true);
      expect(h.rows()).toHaveLength(1);
      // The exact same queued birth becomes releasable once the PID is truly
      // gone; unreadability alone was never accepted as death.
      h.alive.delete(100);
      await advanceTimersAndFlush(5_000);
      expect(h.context.settled).toBe(true);
      expect(h.rows()).toEqual([]);
    } finally {
      h?.cleanup();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not destroy a persistent backend when retirement only detaches it', async () => {
    const destroySession = vi.fn();
    const kill = vi.fn();
    const scope: Record<string, any> = {
      backend: { destroySession, kill, getChildPid: () => null },
      effectiveBackendType: 'tmux',
      stopCodexRpcEngine: vi.fn(async () => true),
    };
    const stop = loadWorkerFunction<(opts?: { destroyBackend?: boolean }) => Promise<boolean>>('stopOwnedProcessesForTraexSettlement', scope);
    await expect(stop({ destroyBackend: false })).resolves.toBe(true);
    expect(destroySession).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it('does not let a superseded spawn catch abandon the newer generation lease', async () => {
    const oldAbandon = vi.fn(async () => {});
    const newAbandon = vi.fn(async () => {});
    const scope: Record<string, any> = {
      closeRequested: false,
      workerSessionEventScope: undefined,
      pendingTraexSpawnAbandon: undefined,
      log: vi.fn(),
    };
    scope.spawnCliBody = vi.fn(async (_cfg: any, opts: any) => {
      // The old body owns oldAbandon. Before its rejection reaches the outer
      // catch, a replacement installs newAbandon in the module-global slot.
      if (opts.traexSpawnAbandonRef) opts.traexSpawnAbandonRef.current = oldAbandon;
      scope.pendingTraexSpawnAbandon = newAbandon;
      throw new Error('old generation failed');
    });
    const spawn = loadWorkerFunction<(cfg: any) => Promise<void>>('spawnCli', scope);
    await expect(spawn({})).rejects.toThrow('old generation failed');
    expect(oldAbandon).toHaveBeenCalledTimes(1);
    expect(newAbandon).not.toHaveBeenCalled();
  });

  it('abandons a pre-exec lease exactly once', async () => {
    const abandon = vi.fn(async () => {});
    const { scope, context } = leaseHarness({ abandon, release: vi.fn(async () => {}) });
    await Promise.all([context.abandon(), context.abandon()]);
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(scope.traexRuntimeLeaseContext).toBeUndefined();
    expect(scope.pendingTraexSpawnAbandon).toBeUndefined();
  });

  it('keeps a failed release retryable instead of marking the context settled', async () => {
    const release = vi.fn()
      .mockRejectedValueOnce(new Error('writer still alive'))
      .mockResolvedValueOnce(undefined);
    const { scope, context } = leaseHarness({ release, abandon: vi.fn(async () => {}) });
    context.running = true;
    await expect(scope.settleTraexSpawnLease(context)).rejects.toThrow('writer still alive');
    expect(context.settled).toBe(false);
    expect(scope.traexRuntimeLeaseContext).toBe(context);
    await scope.settleTraexSpawnLease(context);
    expect(context.settled).toBe(true);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('acquires an independent RPC viewer peer from the same frozen snapshot', async () => {
    const appLease = {
      snapshot: { snapshot: true, traexPath: '/snapshots/combo-a/traex', dir: '/snapshots/combo-a', comboKey: 'combo-a', helperPath: '/snapshots/combo-a/helper' },
      release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    const viewerLease = {
      snapshot: appLease.snapshot,
      release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    const scope: Record<string, any> = {
      traexRuntimeLeaseContext: undefined,
      traexLeaseSettlements: new Set(),
      pendingTraexSpawnAbandon: undefined,
      resolveInstallIdentity: () => ({}),
      readProcessStartIdentity: () => 'worker-birth',
      daemonBirthIdentity: () => ({ daemonPid: process.pid }),
      resolveTraexRuntimeGateWaitMs: () => 0,
      acquireTraexRuntimePeerLease: vi.fn(async () => ({ kind: 'granted', lease: viewerLease })),
      log: vi.fn(),
    };
    scope.stopTraexLeaseHeartbeat = loadWorkerFunction('stopTraexLeaseHeartbeat', scope);
    scope.settleTraexSpawnLease = loadWorkerFunction('settleTraexSpawnLease', scope);
    const create = loadWorkerFunction<(lease: any) => any>('createTraexSpawnLeaseContext', scope);
    scope.createTraexSpawnLeaseContext = create;
    const prepare = loadWorkerFunction<(context: any) => Promise<any>>('prepareTraexRpcViewerLease', scope);
    const app = create(appLease);
    app.running = true;
    app.configuredEntry = '/releases/a/traex';
    const viewer = await prepare(app);
    expect(viewer.context).not.toBe(app);
    expect(viewer.context.lease).toBe(viewerLease);
    expect(viewer.cliPathOverride).toBe('/snapshots/combo-a/traex');
    expect(viewer.configuredEntry.entry).toBe('/releases/a/traex');
    expect(viewer.launchTarget.snapshotDir).toBe('/snapshots/combo-a');

    viewer.context.running = true;
    await scope.settleTraexSpawnLease(viewer.context);
    expect(viewerLease.release).toHaveBeenCalledTimes(1);
    expect(appLease.release).not.toHaveBeenCalled();
    await scope.settleTraexSpawnLease(app);
    expect(appLease.release).toHaveBeenCalledTimes(1);
  });

  it('classifies a timeout from the REAL RPC viewer peer gate as a viewer-blocked error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'traex-real-viewer-peer-'));
    const home = join(root, 'home');
    const releaseA = join(root, 'release-a');
    const releaseB = join(root, 'release-b');
    mkdirSync(home); mkdirSync(releaseA); mkdirSync(releaseB);
    writeFileSync(join(releaseA, 'traex'), 'traex-a');
    writeFileSync(join(releaseB, 'traex'), 'traex-b');
    let app: Awaited<ReturnType<typeof acquireTraexRuntimeLease>> | undefined;
    let unknown: Awaited<ReturnType<typeof acquireTraexRuntimeOccupancy>> | undefined;
    try {
      app = await acquireTraexRuntimeLease({
        traeHome: home, releaseDir: releaseA, snapshotsRoot: join(root, 'snapshots'),
        workerPid: process.pid, daemonPid: process.pid, waitMs: 0,
      });
      expect(app.kind).toBe('granted');
      if (app.kind !== 'granted') return;
      await app.lease.markRunning(process.pid);
      // A live, unproven runtime is a REAL blocker even though the app-server's
      // own content is fully verified and marked running.
      unknown = await acquireTraexRuntimeOccupancy({
        traeHome: home, releaseDir: releaseB, existingRuntime: true,
        workerPid: process.pid, daemonPid: process.pid,
      });
      expect(unknown.kind).toBe('granted');
      const prepare = loadWorkerFunction<(context: any) => Promise<any>>('prepareTraexRpcViewerLease', {
        acquireTraexRuntimePeerLease,
        TraexRuntimeViewerBlockedError,
        resolveTraexRuntimeGateWaitMs: () => 0,
        readProcessStartIdentity: () => 'worker-birth',
        daemonBirthIdentity: () => ({ daemonPid: process.pid }),
      });
      await expect(prepare({ lease: app.lease })).rejects.toMatchObject({
        name: 'TraexRuntimeViewerBlockedError',
        blockers: expect.arrayContaining([expect.objectContaining({ comboKey: '' })]),
      });
      await expect(prepare({ lease: app.lease })).rejects.toBeInstanceOf(TraexRuntimeViewerBlockedError);
    } finally {
      if (unknown?.kind === 'granted') await abandonTraexRuntime(unknown.lease.domain, unknown.lease.occupantId);
      if (app?.kind === 'granted') await abandonTraexRuntime(app.lease.domain, app.lease.occupantId);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('selects the app-server parent lease for an owned RPC viewer', async () => {
    const lease = {
      snapshot: { snapshot: true, traexPath: '/snapshots/combo-a/traex', dir: '/snapshots/combo-a', comboKey: 'combo-a' },
      release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    const scope: Record<string, any> = { traexRuntimeLeaseContext: undefined, pendingTraexSpawnAbandon: undefined, traexLeaseSettlements: new Set(), log: vi.fn() };
    const create = loadWorkerFunction<(lease: any) => any>('createTraexSpawnLeaseContext', scope);
    const resolve = loadWorkerFunction<(cfg: any, engine: any, context: any) => any>('resolveTraexRpcViewerLease', scope);
    const context = create(lease);
    context.running = true;
    expect(resolve({ existingAppServerEndpoint: undefined }, {}, context)).toBe(context);
    expect(resolve({ existingAppServerEndpoint: undefined }, undefined, context)).toBeUndefined();
  });

  it('registers an adopted TraeX runtime as existing occupancy without pre-exec abandonment', async () => {
    const lease = {
      snapshot: { snapshot: false, comboKey: '', traexPath: '/adopted/traex' },
      release: vi.fn(async () => {}), abandon: vi.fn(async () => {}), markRunning: vi.fn(async () => {}),
      markUnknown: vi.fn(async () => {}),
    };
    const scope: Record<string, any> = {
      traexLaunchUsesSharedRuntimeGate: (cfg: any) => !cfg.wrapperCli && cfg.cliLaunchMode !== 'forge-traex',
      resolveCommandEntry: (path: string) => path, resolveCommandReal: (path: string) => path,
      releaseDirForExecutable: (path: string) => `${path}/..`,
      resolveTraexChildHome: () => '/home/trae', botInjectedEnv: () => ({}),
      isTraexProcess: () => true, readProcessStartIdentity: (pid: number) => `birth-${pid}`,
      captureTraexRunningPidContentIdentity: vi.fn(async () => undefined),
      daemonBirthIdentity: () => ({ daemonPid: 123 }),
      acquireTraexRuntimeOccupancy: vi.fn(async () => ({ kind: 'granted', lease })),
      startTraexSpawnLeaseHeartbeat: vi.fn(), traexRuntimeLeaseContext: undefined,
      pendingTraexSpawnAbandon: undefined, log: vi.fn(),
    };
    const create = loadWorkerFunction<(lease: any) => any>('createTraexSpawnLeaseContext', scope);
    scope.createTraexSpawnLeaseContext = create;
    const register = loadWorkerFunction<(cfg: any) => Promise<any>>('registerAdoptedTraexRuntime', scope);
    const cfg = {
      adoptMode: true, cliId: 'traex', cliPathOverride: '/adopted/traex', adoptCliPid: 456,
      envPolicy: undefined, envUnset: undefined, env: undefined, protectedMcpPolicy: undefined,
    };
    const context = await register(cfg, 999);
    expect(context.running).toBe(true);
    expect(scope.traexRuntimeLeaseContext).toBe(context);
    expect(scope.pendingTraexSpawnAbandon).toBeUndefined();
    expect(scope.startTraexSpawnLeaseHeartbeat).toHaveBeenCalledWith(context);
    expect(scope.acquireTraexRuntimeOccupancy).toHaveBeenCalledWith(expect.objectContaining({
      existingRuntime: true, cliPid: 456, cliStart: 'birth-456', fixedPath: true,
    }));
    expect(scope.captureTraexRunningPidContentIdentity).toHaveBeenCalledWith(456, 'birth-456');
    await vi.waitFor(() => expect(lease.markUnknown).toHaveBeenCalledWith(456, 'birth-456'));
    expect(lease.markRunning).not.toHaveBeenCalled();
    await expect(register({ ...cfg, wrapperCli: '/wrapper' })).resolves.toBeUndefined();
    expect(scope.acquireTraexRuntimeOccupancy).toHaveBeenCalledTimes(1);
  });

  it('releases PID-less adopted occupancy only when the adopted pane is proven gone', async () => {
    const { scope, context } = leaseHarness({
      release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    });
    context.running = true;
    scope.effectiveBackendType = 'tmux';
    scope.isObserveBackend = isObserveBackend;
    const settle = loadWorkerFunction<(context: any, backend: any) => void>('settleAdoptedTraexRuntime', scope);
    const observer = {
      captureCurrentScreen: () => '', captureViewport: () => '', getPaneSize: () => null,
      isPaneAlive: () => false,
    };
    settle(context, observer);
    await Promise.resolve();
    expect(context.lease.abandon).toHaveBeenCalledTimes(1);
    expect(context.settled).toBe(true);

    const tracked = leaseHarness({
      release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    });
    tracked.context.cliPid = 999;
    tracked.context.running = true;
    tracked.scope.effectiveBackendType = 'tmux';
    tracked.scope.isObserveBackend = isObserveBackend;
    const settleTracked = loadWorkerFunction<(context: any, backend: any) => void>('settleAdoptedTraexRuntime', tracked.scope);
    settleTracked(tracked.context, observer);
    await Promise.resolve();
    expect(tracked.context.lease.release).toHaveBeenCalledTimes(1);
    expect(tracked.context.lease.abandon).not.toHaveBeenCalled();

    const alive = leaseHarness({
      release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    });
    alive.scope.effectiveBackendType = 'tmux';
    alive.scope.isObserveBackend = isObserveBackend;
    const keepAlive = loadWorkerFunction<(context: any, backend: any) => void>('settleAdoptedTraexRuntime', alive.scope);
    keepAlive(alive.context, { ...observer, isPaneAlive: () => true });
    expect(alive.context.lease.abandon).not.toHaveBeenCalled();
    expect(alive.context.settled).toBe(false);

    const orca = leaseHarness({
      release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    });
    orca.scope.effectiveBackendType = 'orca';
    orca.scope.isObserveBackend = isObserveBackend;
    const keepOrca = loadWorkerFunction<(context: any, backend: any) => void>('settleAdoptedTraexRuntime', orca.scope);
    keepOrca(orca.context, observer);
    expect(orca.context.lease.abandon).not.toHaveBeenCalled();
    expect(orca.context.settled).toBe(false);
  });

  it('waits for an already-started RPC release during shutdown', async () => {
    let finish!: () => void;
    const lease = { release: vi.fn(() => new Promise<void>(resolve => { finish = resolve; })), abandon: vi.fn(async () => {}) };
    const scope: Record<string, any> = {
      traexRuntimeLeaseContext: undefined, traexRpcLeaseContext: undefined,
      traexLeaseSettlements: new Set(),
      pendingTraexSpawnAbandon: undefined, log: vi.fn(),
    };
    scope.stopTraexLeaseHeartbeat = loadWorkerFunction('stopTraexLeaseHeartbeat', scope);
    scope.settleTraexSpawnLease = loadWorkerFunction('settleTraexSpawnLease', scope);
    scope.settleTraexRpcLease = loadWorkerFunction('settleTraexRpcLease', scope);
    const create = loadWorkerFunction<(lease: any) => any>('createTraexSpawnLeaseContext', scope);
    const context = create(lease);
    context.running = true;
    scope.traexRuntimeLeaseContext = context;
    scope.traexRpcLeaseContext = context;
    void scope.settleTraexSpawnLease(context);
    const shutdown = loadWorkerFunction<() => Promise<void>>('settleTraexLeasesForShutdown', scope);
    let finished = false;
    const pending = shutdown().then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    finish();
    await pending;
    expect(finished).toBe(true);
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it('settles both spawn and RPC leases on shutdown', async () => {
    const spawnLease = { release: vi.fn(async () => {}), abandon: vi.fn(async () => {}) };
    const rpcLease = { release: vi.fn(async () => {}), abandon: vi.fn(async () => {}) };
    const scope: Record<string, any> = {
      traexRuntimeLeaseContext: undefined,
      traexRpcLeaseContext: undefined,
      traexLeaseSettlements: new Set(),
      pendingTraexSpawnAbandon: undefined,
      log: vi.fn(),
    };
    scope.stopTraexLeaseHeartbeat = loadWorkerFunction('stopTraexLeaseHeartbeat', scope);
    scope.settleTraexSpawnLease = loadWorkerFunction('settleTraexSpawnLease', scope);
    scope.settleTraexRpcLease = loadWorkerFunction('settleTraexRpcLease', scope);
    const create = loadWorkerFunction<(lease: any) => any>('createTraexSpawnLeaseContext', scope);
    const spawn = create(spawnLease);
    const rpc = create(rpcLease);
    spawn.running = true;
    rpc.running = true;
    scope.traexRuntimeLeaseContext = spawn;
    scope.traexRpcLeaseContext = rpc;
    const shutdown = loadWorkerFunction<() => Promise<void>>('settleTraexLeasesForShutdown', scope);
    await shutdown();
    expect(spawnLease.release).toHaveBeenCalledTimes(1);
    expect(rpcLease.release).toHaveBeenCalledTimes(1);
    expect(spawnLease.abandon).not.toHaveBeenCalled();
    expect(rpcLease.abandon).not.toHaveBeenCalled();
  });

  it('fences a late helper identity capture after root ownership has been recorded', async () => {
    let finishHelper!: (identity: { comboKey: string } | undefined) => void;
    const writes: string[] = [];
    let persisted: { pid: number; comboKey: string } | undefined;
    const lease = {
      occupancyOnly: false,
      snapshot: { snapshot: false, traexPath: '/traex', comboKey: '' },
      markRunning: vi.fn(async (pid: number, _start?: string, identity?: { comboKey?: string }) => {
        writes.push(`running:${pid}`);
        persisted = { pid, comboKey: identity?.comboKey ?? 'existing' };
      }),
      markUnknown: vi.fn(async (pid: number) => {
        writes.push(`unknown:${pid}`);
        persisted = { pid, comboKey: '' };
      }),
      heartbeat: vi.fn(async () => {}), release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    const { scope, context } = leaseHarness(lease);
    Object.assign(scope, {
      traexContentKeyInFlight: new Map(),
      readProcessStartIdentity: (pid: number) => `birth-${pid}`,
      isTraexProcess: () => true,
      process: { platform: 'darwin' },
      captureRunningContentKey: (pid: number) => pid === 2
        ? new Promise<{ comboKey: string } | undefined>(resolve => { finishHelper = resolve; })
        : Promise.resolve({ comboKey: `combo-${pid}` }),
    });
    const attach = loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope);
    attach(2); // helper capture is still pending
    attach(1); // root exec repair captures and records the new ownership first
    await vi.waitFor(() => expect(persisted).toEqual({ pid: 1, comboKey: 'combo-1' }));
    finishHelper(undefined); // an old unknown result must not overwrite the root
    await vi.waitFor(() => expect(scope.traexContentKeyInFlight.size).toBe(0));
    await context.attachWriteChain;
    expect(writes).toEqual(['unknown:1', 'running:1']);
    expect(lease.markUnknown).toHaveBeenCalledWith(1, 'birth-1');
    expect(persisted).toEqual({ pid: 1, comboKey: 'combo-1' });
    expect(context.cliPid).toBe(1);
    scope.stopTraexLeaseHeartbeat();
  });

  it('does not cancel an in-flight backfill when the same PID attaches again', async () => {
    let finishCapture!: (identity: { comboKey: string }) => void;
    const lease = {
      occupancyOnly: false,
      snapshot: { snapshot: false, traexPath: '/traex', comboKey: '' },
      markRunning: vi.fn(async () => {}), markUnknown: vi.fn(async () => {}),
      heartbeat: vi.fn(async () => {}), release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    const { scope, context } = leaseHarness(lease);
    Object.assign(scope, {
      traexContentKeyInFlight: new Map(),
      readProcessStartIdentity: () => 'birth-123', isTraexProcess: () => true,
      process: { platform: 'darwin' },
      captureRunningContentKey: () => new Promise<{ comboKey: string }>(resolve => { finishCapture = resolve; }),
    });
    const attach = loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope);
    attach(123);
    attach(123);
    await context.attachWriteChain;
    expect(lease.markUnknown).toHaveBeenCalledExactlyOnceWith(123, 'birth-123');
    expect(lease.markRunning).not.toHaveBeenCalled();
    finishCapture({ comboKey: 'combo-123' });
    await vi.waitFor(() => expect(scope.traexContentKeyInFlight.size).toBe(0));
    await context.attachWriteChain;
    expect(lease.markRunning).toHaveBeenLastCalledWith(123, 'birth-123', { comboKey: 'combo-123' });
    expect(lease.markUnknown).toHaveBeenCalledTimes(1);
    scope.stopTraexLeaseHeartbeat();
  });

  it('separates in-flight captures when a repeated PID has a different birth', async () => {
    let currentBirth = 'birth-old';
    const captures: Array<(identity: { comboKey: string } | undefined) => void> = [];
    const writes: string[] = [];
    let persisted: { birth: string | undefined; comboKey: string } | undefined;
    const lease = {
      occupancyOnly: false,
      snapshot: { snapshot: false, traexPath: '/traex', comboKey: '' },
      markRunning: vi.fn(async (_pid: number, birth?: string, identity?: { comboKey?: string }) => {
        writes.push(`running:${birth}`);
        persisted = { birth, comboKey: identity?.comboKey ?? '' };
      }),
      markUnknown: vi.fn(async (_pid: number, birth?: string) => {
        writes.push(`unknown:${birth}`);
        persisted = { birth, comboKey: '' };
      }),
      heartbeat: vi.fn(async () => {}), release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    const { scope, context } = leaseHarness(lease);
    Object.assign(scope, {
      traexContentKeyInFlight: new Map(),
      readProcessStartIdentity: () => currentBirth, isTraexProcess: () => true,
      process: { platform: 'darwin' },
      captureRunningContentKey: () => new Promise<{ comboKey: string } | undefined>(resolve => { captures.push(resolve); }),
    });
    const attach = loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope);
    attach(2);
    currentBirth = 'birth-new';
    attach(2);
    expect(captures).toHaveLength(2);
    await context.attachWriteChain;
    expect(persisted).toEqual({ birth: 'birth-new', comboKey: '' });
    captures[1]!({ comboKey: 'combo-new' });
    await vi.waitFor(() => expect(persisted).toEqual({ birth: 'birth-new', comboKey: 'combo-new' }));
    captures[0]!(undefined); // the old birth cannot finish after and replace it
    await vi.waitFor(() => expect(scope.traexContentKeyInFlight.size).toBe(0));
    await context.attachWriteChain;
    expect(writes).toEqual(['unknown:birth-new', 'running:birth-new']);
    expect(persisted).toEqual({ birth: 'birth-new', comboKey: 'combo-new' });
    scope.stopTraexLeaseHeartbeat();
  });

  it('reuses a pending A capture for the latest revision after A→B→A', async () => {
    const captures: Array<{ pid: number; resolve: (identity: { comboKey: string } | undefined) => void }> = [];
    const writes: string[] = [];
    let persisted: { pid: number; comboKey: string } | undefined;
    const lease = {
      occupancyOnly: false,
      snapshot: { snapshot: false, traexPath: '/traex', comboKey: '' },
      markRunning: vi.fn(async (pid: number, _birth?: string, identity?: { comboKey?: string }) => {
        const comboKey = identity?.comboKey ?? '';
        writes.push(`running:${pid}:${comboKey || 'none'}`);
        persisted = { pid, comboKey };
      }),
      markUnknown: vi.fn(async (pid: number) => {
        writes.push(`unknown:${pid}`);
        persisted = { pid, comboKey: '' };
      }),
      heartbeat: vi.fn(async () => {}), release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    const { scope, context } = leaseHarness(lease);
    Object.assign(scope, {
      traexContentKeyInFlight: new Map(),
      readProcessStartIdentity: (pid: number) => `birth-${pid}`, isTraexProcess: () => true,
      process: { platform: 'darwin' },
      captureRunningContentKey: (pid: number) => new Promise<{ comboKey: string } | undefined>(resolve => {
        captures.push({ pid, resolve });
      }),
    });
    const attach = loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope);
    attach(2); // A capture remains pending
    attach(1); // B
    await context.attachWriteChain;
    expect(persisted).toEqual({ pid: 1, comboKey: '' });
    captures.find(call => call.pid === 1)!.resolve(undefined);
    await vi.waitFor(() => expect(writes).toEqual(['unknown:1', 'unknown:1']));
    attach(2); // return to the original, still-live A
    expect(captures.map(call => call.pid)).toEqual([2, 1]);
    await context.attachWriteChain;
    expect(persisted).toEqual({ pid: 2, comboKey: '' });
    captures.find(call => call.pid === 2)!.resolve({ comboKey: 'combo-a' });
    await vi.waitFor(() => expect(persisted).toEqual({ pid: 2, comboKey: 'combo-a' }));
    await context.attachWriteChain;
    expect(writes).toEqual(['unknown:1', 'unknown:1', 'unknown:2', 'running:2:combo-a']);
    expect(scope.traexContentKeyInFlight.size).toBe(0);
    scope.stopTraexLeaseHeartbeat();
  });

  it('serializes an already-running helper write before the newer root write', async () => {
    let finishHelper!: () => void;
    const events: string[] = [];
    let persistedPid: number | undefined;
    const lease = {
      occupancyOnly: false,
      snapshot: { snapshot: false, traexPath: '/traex', comboKey: 'proven' },
      markRunning: vi.fn((pid: number) => {
        events.push(`start:${pid}`);
        if (pid === 2) return new Promise<void>(resolve => {
          finishHelper = () => { persistedPid = 2; events.push('finish:2'); resolve(); };
        });
        persistedPid = pid;
        events.push(`finish:${pid}`);
        return Promise.resolve();
      }),
      markUnknown: vi.fn(async () => {}),
      heartbeat: vi.fn(async () => {}), release: vi.fn(async () => {}), abandon: vi.fn(async () => {}),
    };
    const { scope, context } = leaseHarness(lease);
    Object.assign(scope, {
      traexContentKeyInFlight: new Map(),
      readProcessStartIdentity: (pid: number) => `birth-${pid}`,
      isTraexProcess: () => true,
      process: { platform: 'darwin' },
    });
    const attach = loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope);
    attach(2);
    await vi.waitFor(() => expect(events).toEqual(['start:2']));
    attach(1);
    // Give an unchained newer write a chance to finish while the old write is
    // still pending. With the production chain, the root has not started yet.
    await Promise.resolve();
    await Promise.resolve();
    finishHelper();
    await context.attachWriteChain;
    expect(events).toEqual(['start:2', 'finish:2', 'start:1', 'finish:1']);
    expect(persistedPid).toBe(1);
    scope.stopTraexLeaseHeartbeat();
  });

  it('preserves snapshot identity on non-Linux and fails closed on Linux mismatch', async () => {
    const lease = {
      occupancyOnly: false,
      snapshot: { snapshot: true, traexPath: '/snap/traex', comboKey: '', dir: '/snap' },
      markRunning: vi.fn(async () => {}),
      markUnknown: vi.fn(async () => {}),
      heartbeat: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
      abandon: vi.fn(async () => {}),
    };
    const { scope, context } = leaseHarness(lease);
    Object.assign(scope, {
      traexContentKeyInFlight: new Map(),
      readRunningExeIdentity: () => undefined,
      isTraexProcess: () => true,
      readProcessStartIdentity: () => undefined,
      resolveInstallIdentity: () => ({}),
      sameExecutableObject: () => false,
      captureTraexRunningContentIdentity: async () => ({ comboKey: 'combo', installSignature: 'sig' }),
      captureRunningContentKey: async () => ({ comboKey: 'combo', installSignature: 'sig' }),
      log: vi.fn(),
      process: { platform: 'darwin' },
    });
    const attach = loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope);
    attach(123);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(lease.markRunning).toHaveBeenCalledWith(123, undefined, { comboKey: 'combo', installSignature: 'sig' });
    expect(lease.markUnknown).toHaveBeenCalledExactlyOnceWith(123, undefined);
    expect(lease.markUnknown.mock.invocationCallOrder[0]).toBeLessThan(lease.markRunning.mock.invocationCallOrder[0]!);
    scope.stopTraexLeaseHeartbeat();

    scope.process = { platform: 'linux' };
    context.running = false;
    attach(124);
    await vi.waitFor(() => expect(lease.markUnknown).toHaveBeenCalledWith(124, undefined));
    scope.stopTraexLeaseHeartbeat();
  });
});
