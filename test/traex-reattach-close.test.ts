import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { acquireTraexRuntimeOccupancy } from '../src/services/traex-runtime-gate.js';
import { acquireTraexRuntimeStart, readTraexRuntimeOccupants } from '../src/services/traex-runtime-registry.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { withExclusiveFileLockAsync } from '../src/utils/file-flock.js';
import { standaloneSleep } from './helpers/standalone-sleep.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const sleep = standaloneSleep();

it.skipIf(process.platform !== 'linux' || !sleep.path).each([1, 2, 3])(
  'releases real reattach occupancy after close during blocked PID persistence, without waiting for hash (%s)',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'traex-real-close-'));
    const executable = join(home, 'traex');
    copyFileSync(sleep.path!, executable);
    const child = spawn(executable, ['120'], { stdio: 'ignore' });
    await once(child, 'spawn');
    let unlock!: () => void;
    let finishHash!: (value: undefined) => void;
    let resumeQueue!: () => void;
    let held: Promise<unknown> | undefined;
    let context: any;
    let gate: Awaited<ReturnType<typeof acquireTraexRuntimeOccupancy>> | undefined;
    try {
      gate = await acquireTraexRuntimeOccupancy({
        traeHome: home, releaseDir: home, existingRuntime: true,
        workerPid: process.pid, workerStart: readProcessStartIdentity(process.pid),
        daemonPid: process.ppid, daemonStart: readProcessStartIdentity(process.ppid),
      });
      if (gate.kind !== 'granted') throw new Error(`fixture occupancy: ${gate.kind}`);
      const lease = gate.lease;
      const scope: Record<string, any> = {
        traexRuntimeLeaseContext: undefined, traexSpawnLeaseContext: undefined,
        traexLeaseSettlements: new Set(), pendingTraexSpawnAbandon: undefined,
        log: vi.fn(), traexContentKeyInFlight: new Map(),
        readProcessStartIdentity, isTraexProcess: () => true,
        captureRunningContentKey: () => new Promise<undefined>(resolve => { finishHash = resolve; }),
      };
      scope.stopTraexLeaseHeartbeat = loadWorkerFunction('stopTraexLeaseHeartbeat', scope);
      scope.startTraexSpawnLeaseHeartbeat = loadWorkerFunction('startTraexSpawnLeaseHeartbeat', scope);
      scope.settleTraexSpawnLease = loadWorkerFunction('settleTraexSpawnLease', scope);
      context = loadWorkerFunction<(lease: any) => any>('createTraexSpawnLeaseContext', scope)(lease);
      context.attachWriteChain = new Promise<void>(resolve => { resumeQueue = resolve; });
      scope.traexRuntimeLeaseContext = context;
      scope.traexSpawnLeaseContext = context;
      scope.localTraexSpawnAbandon = context.abandon;
      scope.clearLocalTraexSpawnAbandon = () => {};
      let acquired!: () => void;
      const ready = new Promise<void>(resolve => { acquired = resolve; });
      held = withExclusiveFileLockAsync(lease.domain.lockPath, 5_000, async () => {
        acquired();
        await new Promise<void>(resolve => { unlock = resolve; });
      });
      await ready;
      loadWorkerFunction<(pid: number) => void>('attachTraexLeaseCli', scope)(child.pid!);
      // Queue the real file-lock write before proving that the real child died.
      await vi.waitFor(() => expect(context.attachWriteChain).toBeDefined());
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
      const settling = scope.settleTraexSpawnLease(context);
      expect(readTraexRuntimeOccupants(lease.domain)?.[0]?.cliPid).toBeUndefined();
      resumeQueue();
      unlock();
      await held;
      await settling;
      expect(context.settled).toBe(true);
      expect(readTraexRuntimeOccupants(lease.domain)).toEqual([]);
      // A later content result must not resurrect the departed occupancy.
      finishHash(undefined);
      await Promise.resolve();
      expect(readTraexRuntimeOccupants(lease.domain)).toEqual([]);
      const next = await acquireTraexRuntimeStart(lease.domain, {
        occupantId: 'next-native-start', comboKey: 'new-content',
        workerPid: process.pid, daemonPid: process.ppid,
      });
      expect(next.decision).toBe('start');
    } finally {
      unlock?.();
      resumeQueue?.();
      await held;
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
      }
      if (context?.heartbeat) clearInterval(context.heartbeat);
      if (context?.settlementRetry) clearTimeout(context.settlementRetry);
      rmSync(home, { recursive: true, force: true });
    }
  },
);
