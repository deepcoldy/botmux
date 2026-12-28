import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PersistentBackendTarget } from '../src/adapters/backend/types.js';
import type { DaemonSession } from '../src/core/types.js';
import {
  buildDeviceIsolationInventory,
  commitDeviceIsolationActivation,
  mergePersistedDeviceIsolationSessions,
  prepareDeviceIsolationActivation,
  releaseDeviceIsolationActivation,
  resetDeviceIsolationDaemonForTest,
  setDeviceIsolationDaemonDependenciesForTest,
  setDeviceIsolationDaemonIdentity,
  toDeviceIsolationRuntimeSession,
  type DeviceIsolationRuntimeSession,
} from '../src/core/device-isolation-daemon.js';
import {
  currentDeviceIsolationFreezeLease,
  resetDeviceIsolationActivationForTest,
} from '../src/core/device-isolation-activation.js';

const NONCE_A = 'a'.repeat(43);
const NONCE_B = 'b'.repeat(43);
const ENABLED_AT = '2026-07-22T00:00:00.000Z';
const NOW = Date.parse(ENABLED_AT);

function digest(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function pendingMarker(enabledAt = ENABLED_AT): string {
  return `${JSON.stringify({ version: 1, state: 'pending', enabledAt }, null, 2)}\n`;
}

function activeMarker(enabledAt = ENABLED_AT): string {
  return `${JSON.stringify({
    version: 1,
    state: 'active',
    enabledAt,
    activatedAt: '2026-07-22T00:01:00.000Z',
  }, null, 2)}\n`;
}

function ownedPtySession(
  overrides: Partial<DeviceIsolationRuntimeSession> = {},
): DeviceIsolationRuntimeSession {
  return {
    sessionId: 'session-owned-1',
    adopted: false,
    frozenBackend: 'pty',
    workerPresent: true,
    workerGeneration: 7,
    worker: { pid: 52001, procStart: 'worker-start-1' },
    attestation: {
      backendType: 'pty',
      credentialIsolated: false,
      cli: { pid: 52002, procStart: 'cli-start-1' },
      workerGeneration: 7,
    },
    ...overrides,
  };
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  resetDeviceIsolationActivationForTest();
  resetDeviceIsolationDaemonForTest();
  setDeviceIsolationDaemonIdentity({ larkAppId: 'cli_hardening', bootInstanceId: 'boot-hardening' });
});

afterEach(() => {
  resetDeviceIsolationActivationForTest();
  resetDeviceIsolationDaemonForTest();
});

describe('device-isolation daemon hardening: process liveness & orphan protection', () => {
  it('blocks a workerless session whose attested CLI is still alive instead of marking it quiescent', () => {
    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [{
        sessionId: 'orphan-cli',
        adopted: false,
        frozenBackend: 'pty',
        workerPresent: false,
        attestation: {
          backendType: 'pty',
          credentialIsolated: false,
          cli: { pid: 53001, procStart: 'cli-alive-start' },
          workerGeneration: 3,
        },
      }],
      attestedProcessStart: pid => (pid === 53001 ? 'cli-alive-start' : undefined),
      processExists: pid => pid === 53001,
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.entries[0]).toMatchObject({
      sessionId: 'orphan-cli',
      disposition: 'blocked',
      blocker: 'unattested_worker',
    });
    expect(inventory.blockers).toEqual([
      { sessionId: 'orphan-cli', blocker: 'unattested_worker' },
    ]);
  });

  it('blocks a workerless session whose dying worker identity is still alive', () => {
    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [{
        sessionId: 'dying-worker',
        adopted: false,
        frozenBackend: 'pty',
        workerPresent: false,
        worker: { pid: 53002, procStart: 'worker-alive-start' },
      }],
      processStart: pid => (pid === 53002 ? 'worker-alive-start' : undefined),
      processExists: pid => pid === 53002,
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.entries[0]).toMatchObject({
      sessionId: 'dying-worker',
      disposition: 'blocked',
      blocker: 'unattested_worker',
    });
  });

  it('fails closed as process_identity_unavailable when a workerless CLI liveness probe is unknown or throws', () => {
    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [
        {
          sessionId: 'orphan-unknown',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: false,
          attestation: {
            backendType: 'pty',
            credentialIsolated: false,
            cli: { pid: 53003, procStart: 'cli-start' },
          },
        },
        {
          sessionId: 'orphan-throw',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: false,
          attestation: {
            backendType: 'pty',
            credentialIsolated: false,
            cli: { pid: 53004, procStart: 'cli-start' },
          },
        },
      ],
      attestedProcessStart: (pid) => {
        if (pid === 53004) throw new Error('ps failed');
        return undefined;
      },
      processExists: pid => pid === 53003,
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.blockers).toEqual([
      { sessionId: 'orphan-throw', blocker: 'process_identity_unavailable' },
      { sessionId: 'orphan-unknown', blocker: 'process_identity_unavailable' },
    ]);
  });

  it('stays backwards-compatible and returns quiescent when worker and CLI are provably gone', () => {
    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [{
        sessionId: 'truly-exited',
        adopted: false,
        frozenBackend: 'pty',
        workerPresent: false,
        worker: { pid: 53005, procStart: 'old-worker-start' },
        attestation: {
          backendType: 'pty',
          credentialIsolated: false,
          cli: { pid: 53006, procStart: 'old-cli-start' },
        },
      }],
      processStart: pid => (pid === 53005 ? 'reused-pid-start' : undefined),
      attestedProcessStart: () => undefined,
      processExists: () => false,
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.blockers).toEqual([]);
    expect(inventory.entries[0]).toMatchObject({
      sessionId: 'truly-exited',
      disposition: 'quiescent',
    });
  });

  it('treats a killed-but-unexited worker as workerPresent and preserves row PID for truly exited workers', () => {
    setDeviceIsolationDaemonDependenciesForTest({
      processStart: pid => (pid === 54001 ? 'dying-worker-start' : undefined),
      attestedProcessStart: pid => (pid === 54002 ? 'dying-cli-start' : undefined),
      processExists: pid => pid === 54001 || pid === 54002 || pid === 54003 || pid === 54004,
    });

    const dyingDs = {
      larkAppId: 'cli_hardening',
      worker: { pid: 54001, killed: true, exitCode: null, signalCode: null },
      workerGeneration: 4,
      localProcessAttestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cliPid: 54002,
        cliProcStart: 'dying-cli-start',
        workerGeneration: 4,
      },
      session: { sessionId: 'dying-not-exited', backendType: 'pty' },
    } as unknown as DaemonSession;

    const exitedWithRowPid = {
      larkAppId: 'cli_hardening',
      worker: { pid: 54099, killed: true, exitCode: 0, signalCode: null },
      session: { sessionId: 'exited-row-pid', backendType: 'pty', pid: 54003 },
    } as unknown as DaemonSession;

    const exitedWithUnattestedCliPid = {
      larkAppId: 'cli_hardening',
      worker: { pid: 54098, killed: true, exitCode: null, signalCode: 'SIGTERM' },
      localProcessAttestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cliPid: 54004,
      },
      session: { sessionId: 'exited-cli-no-start', backendType: 'pty' },
    } as unknown as DaemonSession;

    const dyingRuntime = toDeviceIsolationRuntimeSession(dyingDs);
    expect(dyingRuntime.workerPresent).toBe(true);
    expect(dyingRuntime.worker).toEqual({ pid: 54001, procStart: 'dying-worker-start' });

    const exitedRowRuntime = toDeviceIsolationRuntimeSession(exitedWithRowPid);
    expect(exitedRowRuntime.workerPresent).toBe(false);
    expect(exitedRowRuntime.unregisteredPids).toEqual([54003]);

    const exitedCliRuntime = toDeviceIsolationRuntimeSession(exitedWithUnattestedCliPid);
    expect(exitedCliRuntime.workerPresent).toBe(false);
    expect(exitedCliRuntime.unregisteredPids).toEqual([54004]);

    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [dyingRuntime, exitedRowRuntime, exitedCliRuntime],
      processStart: pid => (pid === 54001 ? 'dying-worker-start' : undefined),
      attestedProcessStart: pid => (pid === 54002 ? 'dying-cli-start' : undefined),
      processExists: pid => pid === 54001 || pid === 54002 || pid === 54003 || pid === 54004,
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.entries.find(e => e.sessionId === 'dying-not-exited')).toMatchObject({
      disposition: 'owned_local',
      worker: { pid: 54001, procStart: 'dying-worker-start' },
    });
    expect(inventory.entries.find(e => e.sessionId === 'exited-row-pid')).toMatchObject({
      disposition: 'blocked',
      blocker: 'process_identity_unavailable',
    });
    expect(inventory.entries.find(e => e.sessionId === 'exited-cli-no-start')).toMatchObject({
      disposition: 'blocked',
      blocker: 'process_identity_unavailable',
    });
  });

  it('checks both the durable row PID and an unattested CLI PID after worker exit', () => {
    const exitedWithBothPids = {
      larkAppId: 'cli_hardening',
      worker: { pid: 54098, killed: true, exitCode: 0, signalCode: null },
      workerGeneration: 5,
      localProcessAttestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cliPid: 54004,
        workerGeneration: 5,
      },
      session: { sessionId: 'exited-row-and-cli', backendType: 'pty', pid: 54003 },
    } as unknown as DaemonSession;

    const runtime = toDeviceIsolationRuntimeSession(exitedWithBothPids);
    expect(runtime.workerPresent).toBe(false);
    expect(runtime.unregisteredPids).toEqual([54003, 54004]);

    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [runtime],
      processStart: () => undefined,
      attestedProcessStart: () => undefined,
      processExists: pid => pid === 54004,
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.blockers).toEqual([
      { sessionId: 'exited-row-and-cli', blocker: 'process_identity_unavailable' },
    ]);
  });
});

describe('device-isolation daemon hardening: commit state machine & concurrency', () => {
  it('blocks concurrent release/abort, duplicate commit, and same-nonce prepare while commit is in flight', async () => {
    const marker = pendingMarker();
    const otherMarker = pendingMarker('2026-07-22T00:05:00.000Z');
    let sessions: DeviceIsolationRuntimeSession[] = [ownedPtySession()];
    const live = new Map<number, string>([
      [process.pid, 'daemon-start'],
      [52001, 'worker-start-1'],
      [52002, 'cli-start-1'],
    ]);
    let now = NOW;
    let closeCalls = 0;
    const sleepGate = createDeferred();
    const enteredSleep = createDeferred();

    setDeviceIsolationDaemonDependenciesForTest({
      now: () => now,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => sessions,
      processStart: pid => live.get(pid),
      processExists: pid => live.has(pid),
      readMarker: () => marker,
      closeWorker: () => {
        closeCalls += 1;
        // Leave CLI alive on first poll so commit yields at sleep().
        live.delete(52001);
      },
      sleep: async (ms) => {
        enteredSleep.resolve();
        await sleepGate.promise;
        now += ms;
        live.delete(52002);
        sessions = [{
          sessionId: 'session-owned-1',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: false,
        }];
      },
    });

    const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    expect(prepared.status).toBe(200);
    const leaseId = prepared.body.leaseId as string;

    const firstCommitPromise = commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      markerSha256: digest(marker),
    });

    await enteredSleep.promise;

    // Abort release must be rejected and spawn freeze must remain held.
    expect(releaseDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      abort: true,
    })).toEqual({ status: 423, body: { ok: false, error: 'activation_busy' } });
    expect(currentDeviceIsolationFreezeLease(now)).not.toBeNull();

    // Normal release while committing must also be rejected.
    expect(releaseDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      markerSha256: digest(activeMarker()),
    })).toEqual({ status: 423, body: { ok: false, error: 'activation_busy' } });

    // Same-marker duplicate commit must return 423 and never re-enter teardown.
    expect(await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      markerSha256: digest(marker),
    })).toEqual({ status: 423, body: { ok: false, error: 'activation_busy' } });

    // Different-marker concurrent commit must return 409 marker_mismatch.
    expect(await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      markerSha256: digest(otherMarker),
    })).toEqual({ status: 409, body: { ok: false, error: 'marker_mismatch' } });

    // Same-nonce prepare while committing must return 423 activation_busy.
    expect(prepareDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
    })).toEqual({ status: 423, body: { ok: false, error: 'activation_busy' } });

    expect(closeCalls).toBe(1);

    // Resume teardown and verify original commit finishes cleanly.
    sleepGate.resolve();
    const committed = await firstCommitPromise;
    expect(committed).toMatchObject({ status: 200, body: { ok: true, phase: 'committed' } });
    expect(closeCalls).toBe(1);
  });

  it('rejects commit and rolls back phase to prepared when pending marker is mutated during teardown', async () => {
    let marker: string | null = pendingMarker();
    const originalSha = digest(marker);
    let sessions: DeviceIsolationRuntimeSession[] = [ownedPtySession()];
    const live = new Map<number, string>([
      [process.pid, 'daemon-start'],
      [52001, 'worker-start-1'],
      [52002, 'cli-start-1'],
    ]);

    setDeviceIsolationDaemonDependenciesForTest({
      now: () => NOW,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => sessions,
      processStart: pid => live.get(pid),
      processExists: pid => live.has(pid),
      readMarker: () => marker,
      closeWorker: () => {
        live.delete(52001);
        live.delete(52002);
        sessions = [{
          sessionId: 'session-owned-1',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: false,
        }];
        // Tamper/remove marker while teardown is in progress.
        marker = null;
      },
      sleep: async () => {},
    });

    const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    const leaseId = prepared.body.leaseId as string;

    const failedCommit = await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      markerSha256: originalSha,
    });
    expect(failedCommit).toEqual({ status: 409, body: { ok: false, error: 'marker_mismatch' } });

    // Phase must be rolled back to prepared so abort still works cleanly.
    const aborted = releaseDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      abort: true,
    });
    expect(aborted).toMatchObject({ status: 200, body: { ok: true, aborted: true } });
    expect(currentDeviceIsolationFreezeLease(NOW)).toBeNull();
  });

  it('does not pollute transaction to committed when lease expires right after quiesceOwnedSessions', async () => {
    const marker = pendingMarker();
    let sessions: DeviceIsolationRuntimeSession[] = [ownedPtySession()];
    const live = new Map<number, string>([
      [process.pid, 'daemon-start'],
      [52001, 'worker-start-1'],
      [52002, 'cli-start-1'],
    ]);
    let now = NOW;
    let listCalls = 0;

    setDeviceIsolationDaemonDependenciesForTest({
      now: () => now,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => {
        listCalls += 1;
        // 1: prepare, 2: pre-quiesce check, 3: quiesceOwnedSessions initial snapshot,
        // 4: post-quiesce inventory build -> expire lease right before rebind.
        if (listCalls === 4) {
          now = NOW + 31_000;
        }
        return sessions;
      },
      processStart: pid => live.get(pid),
      processExists: pid => live.has(pid),
      readMarker: () => marker,
      closeWorker: () => {
        live.delete(52001);
        live.delete(52002);
        sessions = [{
          sessionId: 'session-owned-1',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: false,
        }];
      },
      sleep: async () => {},
    });

    const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    const leaseId = prepared.body.leaseId as string;

    const committed = await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      markerSha256: digest(marker),
    });
    expect(committed).toEqual({ status: 409, body: { ok: false, error: 'lease_expired' } });

    // Transaction must have been cleared rather than stuck in committed/committing.
    const nextPrepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_B });
    expect(nextPrepared).toMatchObject({ status: 200, body: { ok: true, phase: 'prepared' } });
  });

  it('rolls back phase to prepared when daemon identity becomes unavailable after teardown', async () => {
    const marker = pendingMarker();
    let sessions: DeviceIsolationRuntimeSession[] = [ownedPtySession()];
    const live = new Map<number, string>([
      [process.pid, 'daemon-start'],
      [52001, 'worker-start-1'],
      [52002, 'cli-start-1'],
    ]);

    setDeviceIsolationDaemonDependenciesForTest({
      now: () => NOW,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => sessions,
      processStart: pid => live.get(pid),
      processExists: pid => live.has(pid),
      readMarker: () => marker,
      closeWorker: () => {
        live.delete(52001);
        live.delete(52002);
        sessions = [{
          sessionId: 'session-owned-1',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: false,
        }];
        setDeviceIsolationDaemonIdentity(null);
      },
      sleep: async () => {},
    });

    const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    const leaseId = prepared.body.leaseId as string;

    const failed = await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      markerSha256: digest(marker),
    });
    expect(failed).toEqual({ status: 503, body: { ok: false, error: 'daemon_identity_unavailable' } });

    // Restore identity and confirm phase was rolled back to prepared (abort still allowed).
    setDeviceIsolationDaemonIdentity({ larkAppId: 'cli_hardening', bootInstanceId: 'boot-hardening' });
    const aborted = releaseDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId,
      abort: true,
    });
    expect(aborted).toMatchObject({ status: 200, body: { ok: true, aborted: true } });
  });

  it('releases the freeze lease when prepare fails during baseResponse or inventory build', () => {
    let daemonStartCalls = 0;
    setDeviceIsolationDaemonDependenciesForTest({
      now: () => NOW,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => [],
      processStart: (pid) => {
        if (pid !== process.pid) return undefined;
        daemonStartCalls += 1;
        // Pass entry pre-check (call 1), fail inside baseResponse (call 2), then recover.
        return daemonStartCalls === 2 ? undefined : 'daemon-start';
      },
      processExists: () => false,
    });

    const failed = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    expect(failed).toEqual({ status: 503, body: { ok: false, error: 'daemon_identity_unavailable' } });
    expect(currentDeviceIsolationFreezeLease(NOW)).toBeNull();

    // Another caller with a new nonce must not be wedged behind 423 activation_busy.
    const recovered = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_B });
    expect(recovered).toMatchObject({ status: 200, body: { ok: true, phase: 'prepared' } });

    // Clean up and verify inventory_unavailable also leaves no leaked lease or stale transaction.
    expect(releaseDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_B,
      leaseId: recovered.body.leaseId as string,
      abort: true,
    }).status).toBe(200);

    let throwInventory = true;
    setDeviceIsolationDaemonDependenciesForTest({
      now: () => NOW,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => {
        if (throwInventory) throw new Error('store corrupt');
        return [];
      },
      processStart: pid => (pid === process.pid ? 'daemon-start' : undefined),
      processExists: () => false,
    });
    expect(prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A }))
      .toEqual({ status: 503, body: { ok: false, error: 'inventory_unavailable' } });
    expect(currentDeviceIsolationFreezeLease(NOW)).toBeNull();

    throwInventory = false;
    expect(prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_B }))
      .toMatchObject({ status: 200, body: { ok: true, phase: 'prepared' } });
  });

  it('releases the lease when dataDir becomes unavailable while building the response', () => {
    let dataDirCalls = 0;
    setDeviceIsolationDaemonDependenciesForTest({
      now: () => NOW,
      dataDir: () => {
        dataDirCalls += 1;
        // Entry pre-check is call 1; baseResponse is call 2.
        if (dataDirCalls === 2) throw new Error('data dir unavailable');
        return '/tmp/botmux-hardening-data';
      },
      listSessions: () => [],
      processStart: () => 'daemon-start',
      processExists: () => false,
    });

    const failed = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    expect(failed).toEqual({ status: 503, body: { ok: false, error: 'daemon_identity_unavailable' } });
    expect(currentDeviceIsolationFreezeLease(NOW)).toBeNull();

    const recovered = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_B });
    expect(recovered).toMatchObject({ status: 200, body: { ok: true, phase: 'prepared' } });
    expect(releaseDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_B,
      leaseId: recovered.body.leaseId as string,
      abort: true,
    }).status).toBe(200);
  });
});

describe('device-isolation daemon hardening: PID validation & self-signal protection', () => {
  const invalidPids = [0, -1, -999, Number.NaN, 1.5, Number.POSITIVE_INFINITY, process.pid];

  it.each(invalidPids)(
    'fails closed on invalid or self PID (%s) across worker, cli, and unregisteredPids without probing or signaling',
    (badPid) => {
      const existsCalls: number[] = [];
      const signalCalls: Array<{ pid: number; signal: NodeJS.Signals }> = [];
      const cliStartCalls: number[] = [];
      const workerStartCalls: number[] = [];

      const sessions: DeviceIsolationRuntimeSession[] = [
        {
          sessionId: 'bad-unregistered',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: false,
          unregisteredPids: [badPid],
        },
        {
          sessionId: 'bad-live-cli',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: true,
          workerGeneration: 1,
          worker: { pid: 55001, procStart: 'w-start' },
          attestation: {
            backendType: 'pty',
            credentialIsolated: false,
            cli: { pid: badPid, procStart: 'daemon-start' },
            workerGeneration: 1,
          },
        },
        {
          sessionId: 'bad-live-worker',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: true,
          workerGeneration: 1,
          worker: { pid: badPid, procStart: 'daemon-start' },
          attestation: {
            backendType: 'pty',
            credentialIsolated: false,
            cli: { pid: 55002, procStart: 'c-start' },
            workerGeneration: 1,
          },
        },
        {
          sessionId: 'bad-workerless-cli',
          adopted: false,
          frozenBackend: 'pty',
          workerPresent: false,
          attestation: {
            backendType: 'pty',
            credentialIsolated: false,
            cli: { pid: badPid, procStart: 'daemon-start' },
          },
        },
      ];

      setDeviceIsolationDaemonDependenciesForTest({
        dataDir: () => '/tmp/botmux-hardening-data',
        listSessions: () => sessions,
        processStart: (pid) => {
          if (pid === process.pid) return 'daemon-start';
          workerStartCalls.push(pid);
          return 'w-start';
        },
        attestedProcessStart: (pid) => {
          cliStartCalls.push(pid);
          return 'daemon-start';
        },
        processExists: (pid) => {
          existsCalls.push(pid);
          return true;
        },
        signalProcess: (pid, signal) => {
          signalCalls.push({ pid, signal });
        },
      });

      const inventory = buildDeviceIsolationInventory();
      expect(inventory.blockers).toEqual([
        { sessionId: 'bad-live-cli', blocker: 'process_identity_unavailable' },
        { sessionId: 'bad-live-worker', blocker: 'process_identity_unavailable' },
        { sessionId: 'bad-unregistered', blocker: 'process_identity_unavailable' },
        { sessionId: 'bad-workerless-cli', blocker: 'process_identity_unavailable' },
      ]);

      // Neither processExists nor attestedProcessStart nor signalProcess may ever receive badPid.
      expect(existsCalls).toEqual([]);
      expect(cliStartCalls).toEqual([]);
      expect(workerStartCalls).toEqual([]);
      expect(signalCalls).toEqual([]);

      // prepare must also refuse activation rather than entering teardown.
      const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
      expect(prepared).toMatchObject({ status: 409, body: { ok: false, error: 'activation_blocked' } });
    },
  );

  it('preserves forged self/zero/negative cliPid in toDeviceIsolationRuntimeSession and persisted merge', () => {
    setDeviceIsolationDaemonDependenciesForTest({
      processStart: pid => (pid === 55100 ? 'w-start' : 'daemon-start'),
      attestedProcessStart: () => 'daemon-start',
      processExists: () => false,
    });

    const forgedSelfCli = toDeviceIsolationRuntimeSession({
      larkAppId: 'cli_hardening',
      worker: { pid: 55100, killed: false, exitCode: null, signalCode: null },
      workerGeneration: 2,
      localProcessAttestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cliPid: process.pid,
        cliProcStart: 'daemon-start',
        workerGeneration: 2,
      },
      session: { sessionId: 'forged-self-cli', backendType: 'pty' },
    } as unknown as DaemonSession);

    const forgedZeroCli = toDeviceIsolationRuntimeSession({
      larkAppId: 'cli_hardening',
      worker: null,
      localProcessAttestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cliPid: 0,
        cliProcStart: 'zero-start',
      },
      session: { sessionId: 'forged-zero-cli', backendType: 'pty' },
    } as unknown as DaemonSession);

    const mergedNegativePersisted = mergePersistedDeviceIsolationSessions([], [{
      sessionId: 'persisted-neg-pid',
      status: 'active',
      backendType: 'pty',
      pid: -1,
    } as any]);

    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [forgedSelfCli, forgedZeroCli, ...mergedNegativePersisted],
      processStart: pid => (pid === 55100 ? 'w-start' : 'daemon-start'),
      attestedProcessStart: () => 'daemon-start',
      processExists: () => false,
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.blockers).toEqual([
      { sessionId: 'forged-self-cli', blocker: 'process_identity_unavailable' },
      { sessionId: 'forged-zero-cli', blocker: 'process_identity_unavailable' },
      { sessionId: 'persisted-neg-pid', blocker: 'process_identity_unavailable' },
    ]);
  });
});

describe('device-isolation daemon hardening: teardown resilience & backend consistency', () => {
  it.each([
    'listSessions',
    'processStart',
    'attestedProcessStart',
    'processExists',
    'probePersistent',
    'sleep',
  ] as const)(
    'returns stable 503 teardown_unverified instead of rejecting when %s throws during commit',
    async (failingDep) => {
      const marker = pendingMarker();
      let now = NOW;
      let inQuiesce = false;
      const zmxTarget: PersistentBackendTarget = {
        backendType: 'zmx',
        sessionName: 'bmx-resil001',
      };
      const session: DeviceIsolationRuntimeSession = {
        sessionId: 'resil001-session',
        adopted: false,
        frozenBackend: 'zmx',
        persistentBackendTarget: zmxTarget,
        workerPresent: true,
        workerGeneration: 3,
        worker: { pid: 56001, procStart: 'w-start' },
        attestation: {
          backendType: 'zmx',
          credentialIsolated: false,
          cli: { pid: 56002, procStart: 'c-start' },
          workerGeneration: 3,
        },
      };
      let listCallCount = 0;

      setDeviceIsolationDaemonDependenciesForTest({
        now: () => now,
        dataDir: () => '/tmp/botmux-hardening-data',
        listSessions: () => {
          listCallCount += 1;
          // 1: prepare, 2: commit pre-check, 3: quiesceOwnedSessions
          if (listCallCount === 3) {
            inQuiesce = true;
            if (failingDep === 'listSessions') {
              throw new Error('listSessions boom');
            }
          }
          return [session];
        },
        processStart: (pid) => {
          if (pid === process.pid) return 'daemon-start';
          if (inQuiesce && failingDep === 'processStart') throw new Error('processStart boom');
          if (inQuiesce && failingDep === 'processExists') return undefined;
          return pid === 56001 ? 'w-start' : undefined;
        },
        attestedProcessStart: (pid) => {
          if (inQuiesce && failingDep === 'attestedProcessStart') throw new Error('attestedProcessStart boom');
          if (inQuiesce && failingDep === 'processExists') return undefined;
          return pid === 56002 ? 'c-start' : undefined;
        },
        processExists: () => {
          if (inQuiesce && failingDep === 'processExists') throw new Error('processExists boom');
          return true;
        },
        probePersistent: () => {
          if (inQuiesce && failingDep === 'probePersistent') throw new Error('probePersistent boom');
          return 'exists';
        },
        killPersistent: () => {},
        closeWorker: () => {},
        signalProcess: () => {},
        readMarker: () => marker,
        sleep: async (ms) => {
          if (inQuiesce && failingDep === 'sleep') throw new Error('sleep boom');
          now += ms;
        },
      });

      const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
      expect(prepared.status).toBe(200);
      const leaseId = prepared.body.leaseId as string;

      const committed = await commitDeviceIsolationActivation({
        activationVersion: 1,
        nonce: NONCE_A,
        leaseId,
        markerSha256: digest(marker),
      });

      expect(committed).toEqual({ status: 503, body: { ok: false, error: 'teardown_unverified' } });

      // Phase rolled back cleanly to prepared; abort succeeds without being stuck in committing.
      const aborted = releaseDeviceIsolationActivation({
        activationVersion: 1,
        nonce: NONCE_A,
        leaseId,
        abort: true,
      });
      expect(aborted).toMatchObject({ status: 200, body: { ok: true, aborted: true } });
    },
  );

  it('continues tearing down sibling targets and escalating signals when target 1 disappears or closeWorker throws', async () => {
    const marker = pendingMarker();
    let now = NOW;
    const zmx1: PersistentBackendTarget = { backendType: 'zmx', sessionName: 'bmx-target01' };
    const target1: DeviceIsolationRuntimeSession = {
      sessionId: 'target01-vanish',
      adopted: false,
      frozenBackend: 'zmx',
      persistentBackendTarget: zmx1,
      workerPresent: true,
      workerGeneration: 5,
      worker: { pid: 57001, procStart: 'w1-start' },
      attestation: {
        backendType: 'zmx',
        credentialIsolated: false,
        cli: { pid: 57002, procStart: 'c1-start' },
        workerGeneration: 5,
      },
    };
    const target2: DeviceIsolationRuntimeSession = {
      sessionId: 'target02-sibling',
      adopted: false,
      frozenBackend: 'pty',
      workerPresent: true,
      workerGeneration: 8,
      worker: { pid: 57003, procStart: 'w2-start' },
      attestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cli: { pid: 57004, procStart: 'c2-start' },
        workerGeneration: 8,
      },
    };
    const target3: DeviceIsolationRuntimeSession = {
      sessionId: 'target03-close-throws',
      adopted: false,
      frozenBackend: 'pty',
      workerPresent: true,
      workerGeneration: 9,
      worker: { pid: 57005, procStart: 'w3-start' },
      attestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cli: { pid: 57006, procStart: 'c3-start' },
        workerGeneration: 9,
      },
    };

    let currentSessions: DeviceIsolationRuntimeSession[] = [target1, target2, target3];
    const live = new Map<number, string>([
      [process.pid, 'daemon-start'],
      [57001, 'w1-start'],
      [57002, 'c1-start'],
      [57003, 'w2-start'],
      [57004, 'c2-start'],
      [57005, 'w3-start'],
      [57006, 'c3-start'],
    ]);
    let zmx1Exists = true;
    const closedIds: string[] = [];
    const killedPersistent: string[] = [];
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let listCallCount = 0;

    setDeviceIsolationDaemonDependenciesForTest({
      now: () => now,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => {
        listCallCount += 1;
        // At quiesceOwnedSessions snapshot (call 3), target1 has vanished from the runtime map.
        if (listCallCount === 3) {
          return [target2, target3];
        }
        return currentSessions;
      },
      processStart: pid => live.get(pid),
      processExists: pid => live.has(pid),
      probePersistent: target => (target.sessionName === zmx1.sessionName && zmx1Exists ? 'exists' : 'missing'),
      killPersistent: (target, sessionId) => {
        killedPersistent.push(sessionId);
        if (target.sessionName === zmx1.sessionName) zmx1Exists = false;
      },
      closeWorker: (session) => {
        closedIds.push(session.sessionId);
        if (session.sessionId === target3.sessionId) {
          throw new Error('closeWorker IPC broken');
        }
        if (session.sessionId === target2.sessionId) {
          live.delete(57003);
          live.delete(57004);
        }
      },
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === 'SIGTERM') {
          // Target 1 & target 3 residual processes exit upon SIGTERM escalation.
          live.delete(pid);
        }
        if (!live.has(57001) && !live.has(57002) && !live.has(57005) && !live.has(57006)) {
          currentSessions = [];
        }
      },
      readMarker: () => marker,
      sleep: async (ms) => { now += ms; },
    });

    const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    expect(prepared.status).toBe(200);

    const committed = await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId: prepared.body.leaseId as string,
      markerSha256: digest(marker),
    });

    expect(committed).toMatchObject({ status: 200, body: { ok: true, phase: 'committed' } });
    // Target 2 and target 3 both received closeWorker despite target 1 missing and target 3 throwing.
    expect(closedIds).toEqual(['target02-sibling', 'target03-close-throws']);
    // Target 1 still had its persistent backend killed and residual PIDs escalated.
    expect(killedPersistent).toEqual(['target01-vanish']);
    expect(signals).toEqual(expect.arrayContaining([
      { pid: 57001, signal: 'SIGTERM' },
      { pid: 57002, signal: 'SIGTERM' },
      { pid: 57005, signal: 'SIGTERM' },
      { pid: 57006, signal: 'SIGTERM' },
    ]));
    expect(zmx1Exists).toBe(false);
  });

  it('does not invoke closeWorker when live worker generation or PID drifted from prepared snapshot', async () => {
    const marker = pendingMarker();
    let now = NOW;
    const preparedSession = ownedPtySession({
      sessionId: 'drift-session',
      workerGeneration: 10,
      worker: { pid: 58001, procStart: 'w-old' },
      attestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cli: { pid: 58002, procStart: 'c-old' },
        workerGeneration: 10,
      },
    });
    const replacedSession = ownedPtySession({
      sessionId: 'drift-session',
      workerGeneration: 11,
      worker: { pid: 58011, procStart: 'w-new' },
      attestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cli: { pid: 58012, procStart: 'c-new' },
        workerGeneration: 11,
      },
    });
    const live = new Map<number, string>([
      [process.pid, 'daemon-start'],
      [58001, 'w-old'],
      [58002, 'c-old'],
      [58011, 'w-new'],
      [58012, 'c-new'],
    ]);
    let listCalls = 0;
    const closedWorkers: number[] = [];

    setDeviceIsolationDaemonDependenciesForTest({
      now: () => now,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => {
        listCalls += 1;
        // 1: prepare, 2: commit pre-check -> original snapshot; 3+: replaced generation
        return listCalls <= 2 ? [preparedSession] : [replacedSession];
      },
      processStart: pid => live.get(pid),
      processExists: pid => live.has(pid),
      closeWorker: (session) => {
        if (session.worker) closedWorkers.push(session.worker.pid);
      },
      signalProcess: (pid, signal) => {
        if (signal === 'SIGTERM') live.delete(pid);
      },
      readMarker: () => marker,
      sleep: async (ms) => { now += ms; },
    });

    const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    expect(prepared.status).toBe(200);

    const committed = await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId: prepared.body.leaseId as string,
      markerSha256: digest(marker),
    });

    // Must not close the newer generation worker, and must fail closed on post-quiesce check.
    expect(closedWorkers).toEqual([]);
    expect(committed).toEqual({ status: 409, body: { ok: false, error: 'unsafe_local_process' } });
  });

  it('keeps exact worker-less Herdr agent teardown reachable and escalates its alive CLI', async () => {
    const marker = pendingMarker();
    const target: PersistentBackendTarget = {
      backendType: 'herdr',
      sessionName: 'shared-host',
      agentName: 'owned-agent',
    };
    let now = NOW;
    let agentExists = true;
    let cliAlive = true;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const session: DeviceIsolationRuntimeSession = {
      sessionId: 'herdr-workerless-cli',
      adopted: false,
      frozenBackend: 'herdr',
      persistentBackendTarget: target,
      workerPresent: false,
      workerGeneration: 9,
      attestation: {
        backendType: 'herdr',
        credentialIsolated: false,
        cli: { pid: 63002, procStart: 'herdr-cli-start' },
        workerGeneration: 9,
      },
    };

    setDeviceIsolationDaemonDependenciesForTest({
      now: () => now,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => [session],
      processStart: pid => {
        if (pid === process.pid) return 'daemon-start';
        return pid === 63002 && cliAlive ? 'herdr-cli-start' : undefined;
      },
      processExists: pid => pid === 63002 && cliAlive,
      probePersistent: () => (agentExists ? 'exists' : 'missing'),
      killPersistent: () => { agentExists = false; },
      closeWorker: () => { throw new Error('worker-less session must not close a worker'); },
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (pid === 63002 && signal === 'SIGTERM') cliAlive = false;
      },
      readMarker: () => marker,
      sleep: async ms => { now += ms; },
    });

    const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    expect(prepared.status).toBe(200);
    expect(prepared.body.inventory).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: 'herdr-workerless-cli',
        disposition: 'owned_local',
        cli: { pid: 63002, procStart: 'herdr-cli-start' },
      }),
    ]));

    const committed = await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId: prepared.body.leaseId as string,
      markerSha256: digest(marker),
    });

    expect(committed).toMatchObject({ status: 200, body: { phase: 'committed' } });
    expect(agentExists).toBe(false);
    expect(cliAlive).toBe(false);
    expect(signals).toEqual(expect.arrayContaining([
      { pid: 63002, signal: 'SIGTERM' },
    ]));
  });

  it('does not commit worker-less Herdr teardown when its attested CLI survives escalation', async () => {
    const marker = pendingMarker();
    const target: PersistentBackendTarget = {
      backendType: 'herdr',
      sessionName: 'shared-host',
      agentName: 'owned-agent',
    };
    let now = NOW;
    let agentExists = true;
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const session: DeviceIsolationRuntimeSession = {
      sessionId: 'herdr-workerless-cli-survivor',
      adopted: false,
      frozenBackend: 'herdr',
      persistentBackendTarget: target,
      workerPresent: false,
      attestation: {
        backendType: 'herdr',
        credentialIsolated: false,
        cli: { pid: 63003, procStart: 'herdr-cli-start' },
        workerGeneration: 9,
      },
    };

    setDeviceIsolationDaemonDependenciesForTest({
      now: () => now,
      dataDir: () => '/tmp/botmux-hardening-data',
      listSessions: () => [session],
      processStart: pid => (pid === process.pid
        ? 'daemon-start'
        : pid === 63003 ? 'herdr-cli-start' : undefined),
      processExists: pid => pid === 63003,
      probePersistent: () => (agentExists ? 'exists' : 'missing'),
      killPersistent: () => { agentExists = false; },
      closeWorker: () => { throw new Error('worker-less session must not close a worker'); },
      signalProcess: (pid, signal) => { signals.push({ pid, signal }); },
      readMarker: () => marker,
      sleep: async ms => { now += ms; },
    });

    const prepared = prepareDeviceIsolationActivation({ activationVersion: 1, nonce: NONCE_A });
    expect(prepared.status).toBe(200);

    const committed = await commitDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId: prepared.body.leaseId as string,
      markerSha256: digest(marker),
    });

    expect(committed).toEqual({ status: 503, body: { ok: false, error: 'teardown_unverified' } });
    expect(agentExists).toBe(false);
    expect(signals).toEqual(expect.arrayContaining([
      { pid: 63003, signal: 'SIGTERM' },
      { pid: 63003, signal: 'SIGKILL' },
    ]));

    const aborted = releaseDeviceIsolationActivation({
      activationVersion: 1,
      nonce: NONCE_A,
      leaseId: prepared.body.leaseId as string,
      abort: true,
    });
    expect(aborted).toMatchObject({ status: 200, body: { ok: true, aborted: true } });
  });

  it('blocks backend metadata inconsistencies including riff with local resources or mismatched persistent target', () => {
    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [
        {
          sessionId: 'riff-clean',
          adopted: false,
          frozenBackend: 'riff',
          workerPresent: true,
          workerGeneration: 1,
        },
        {
          sessionId: 'riff-with-persistent',
          adopted: false,
          frozenBackend: 'riff',
          persistentBackendTarget: { backendType: 'zmx', sessionName: 'bmx-rogue' },
          workerPresent: false,
        },
        {
          sessionId: 'riff-bare-cli-pid',
          adopted: false,
          frozenBackend: 'riff',
          workerPresent: true,
          workerGeneration: 1,
          attestation: {
            backendType: 'riff',
            credentialIsolated: false,
            cliPid: 59003,
            workerGeneration: 1,
          },
        },
        {
          sessionId: 'riff-with-cli',
          adopted: false,
          frozenBackend: 'riff',
          workerPresent: true,
          workerGeneration: 1,
          attestation: {
            backendType: 'riff',
            credentialIsolated: false,
            cli: { pid: 59001, procStart: 'rogue-cli' },
            workerGeneration: 1,
          },
        },
        {
          sessionId: 'pty-with-zmx-target',
          adopted: false,
          frozenBackend: 'pty',
          persistentBackendTarget: { backendType: 'zmx', sessionName: 'bmx-mismatch' },
          workerPresent: false,
        },
        {
          sessionId: 'zmx-with-herdr-target',
          adopted: false,
          frozenBackend: 'zmx',
          persistentBackendTarget: { backendType: 'herdr', sessionName: 'shared', agentName: 'agent-1' },
          workerPresent: false,
        },
      ],
      probePersistent: () => 'missing',
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.entries.find(e => e.sessionId === 'riff-clean')).toMatchObject({
      disposition: 'safe_remote',
    });
    expect(inventory.blockers).toEqual([
      { sessionId: 'pty-with-zmx-target', blocker: 'backend_inconsistent' },
      { sessionId: 'riff-bare-cli-pid', blocker: 'backend_inconsistent' },
      { sessionId: 'riff-with-cli', blocker: 'backend_inconsistent' },
      { sessionId: 'riff-with-persistent', blocker: 'backend_inconsistent' },
      { sessionId: 'zmx-with-herdr-target', blocker: 'backend_inconsistent' },
    ]);
  });

  it('preserves a bare riff cliPid through the runtime projection and blocks it', () => {
    const runtime = toDeviceIsolationRuntimeSession({
      larkAppId: 'cli_hardening',
      worker: { pid: 59002, exitCode: null, signalCode: null },
      workerGeneration: 1,
      localProcessAttestation: {
        backendType: 'riff',
        credentialIsolated: false,
        cliPid: 59003,
        workerGeneration: 1,
      },
      session: { sessionId: 'riff-projected-bare-cli', backendType: 'riff' },
    } as unknown as DaemonSession);

    expect(runtime.attestation?.cliPid).toBe(59003);

    setDeviceIsolationDaemonDependenciesForTest({
      listSessions: () => [runtime],
      processStart: () => undefined,
      attestedProcessStart: () => undefined,
      processExists: () => false,
    });

    const inventory = buildDeviceIsolationInventory();
    expect(inventory.blockers).toEqual([
      { sessionId: 'riff-projected-bare-cli', blocker: 'backend_inconsistent' },
    ]);
  });
});
