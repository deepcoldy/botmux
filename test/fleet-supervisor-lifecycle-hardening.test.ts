import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FleetSupervisor,
  pidAlive,
  type FleetBotSpec,
  type FleetGroupResolution,
} from '../src/core/fleet-supervisor.js';
import {
  enqueueFleetCommand,
  readFleetCommands,
  type FleetCommand,
  type FleetCommandResult,
} from '../src/core/fleet-command-queue.js';
import {
  mutateFleetState,
  readFleetState,
  writeFleetState,
} from '../src/core/fleet-state-store.js';
import {
  freshProc,
  type ExternalRestartPolicy,
} from '../src/core/fleet-supervisor-policy.js';
import {
  fleetProcessIdentityRuntime,
  type FleetProcessIdentityRuntime,
} from '../src/core/fleet-process-identity.js';

const dirs: string[] = [];
const supervisors: FleetSupervisor[] = [];
const strayPids: number[] = [];

function tmp(prefix = 'fleet-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(20);
  }
  return predicate();
}

function readLines(filePath: string): string[] {
  return existsSync(filePath)
    ? readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean)
    : [];
}

function stayScript(markerPath: string, tag: string): string {
  return `require('node:fs').appendFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(tag)} + '\\n');`
    + `process.on('SIGTERM', () => process.exit(0));`
    + `setInterval(() => {}, 1000);`;
}

function heldTermScript(markerPath: string, tag: string, signalPath: string, releasePath: string): string {
  // The supervisor may send SIGTERM as soon as it sees the marker. Publish it last.
  return `
const fs = require('node:fs');
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(signalPath)}, 'term\\n');
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(${JSON.stringify(releasePath)})) {
    if (Date.now() > deadline) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  process.exit(0);
});
setInterval(() => {}, 1000);
fs.appendFileSync(${JSON.stringify(markerPath)}, ${JSON.stringify(tag)} + '\\n');`;
}

function externalSpec(
  name: string,
  script: string,
  extra: Partial<NonNullable<FleetBotSpec['external']>> = {},
  topExtra: Partial<FleetBotSpec> = {},
): FleetBotSpec {
  return {
    name,
    appId: '',
    botIndex: -1,
    ...topExtra,
    external: {
      command: process.execPath,
      args: ['-e', script],
      killTimeoutMs: 2_000,
      ...extra,
    },
  };
}

function openFdCount(): number | undefined {
  for (const dir of ['/dev/fd', '/proc/self/fd']) {
    if (existsSync(dir)) return readdirSync(dir).length;
  }
  return undefined;
}

function createSupervisor(
  root: string,
  extra: Partial<ConstructorParameters<typeof FleetSupervisor>[0]> = {},
): { sup: FleetSupervisor; statePath: string; commandPath: string } {
  const statePath = join(root, 'fleet.json');
  const commandPath = join(root, 'fleet-commands.json');
  const distDir = join(root, 'dist');
  mkdirSync(distDir, { recursive: true });
  const sup = new FleetSupervisor({
    statePath,
    commandPath,
    distDir,
    daemonEnv: {},
    cwd: root,
    log: () => {},
    ...extra,
  });
  supervisors.push(sup);
  return { sup, statePath, commandPath };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.setSystemTime();
  for (const sup of supervisors.splice(0)) {
    try { await sup.stopAll(); } catch { /* already handled in test */ }
  }
  for (const pid of strayPids.splice(0)) {
    if (pid > 1) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('FleetSupervisor restart timers, generation atomicity, and start() guards', () => {
  it('consumes liveGeneration atomically on duplicate error+exit events without scheduling two restart timers', async () => {
    const root = tmp();
    const { sup, statePath } = createSupervisor(root, {
      policy: { maxRestarts: 5, restartDelayMs: 60_000 },
    });
    sup.start([]);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const missing: FleetBotSpec = {
        name: 'missing-bin-member',
        appId: '',
        botIndex: -1,
        external: { command: join(root, 'definitely-missing-binary') },
      };
      sup.startOneBot(missing);
      const child = (sup as unknown as { children: Map<string, ChildProcess> }).children.get(missing.name);
      expect(child).toBeDefined();

      // Simulate duplicate terminal events on a child that failed to spawn:
      // an 'error' event followed immediately by an 'exit' event.
      child!.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      child!.emit('exit', 1, null);

      const row = readFleetState(statePath)?.procs.find((p) => p.name === missing.name);
      expect(row).toMatchObject({ status: 'launching', pid: 0, restarts: 1 });
      expect(vi.getTimerCount()).toBe(1);

      // Stopping cancels the single restart timer cleanly with zero leaked timers.
      await sup.stopOneBot(missing.name);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('respawns a non-policy crashed member with the spec refreshed during backoff instead of the stale closure spec', async () => {
    const root = tmp();
    const marker = join(root, 'launches.log');
    const v1 = externalSpec('wecom-refresh-backoff', stayScript(marker, 'v1'), { configHash: 'h1' }, { group: 'wecom' });
    const v2 = externalSpec('wecom-refresh-backoff', stayScript(marker, 'v2'), { configHash: 'h2' }, { group: 'wecom' });
    let resolution: FleetGroupResolution = { members: [v1], indeterminate: [] };
    const { sup, statePath } = createSupervisor(root, {
      policy: { maxRestarts: 5, restartDelayMs: 250 },
      resolveGroup: () => resolution,
    });

    sup.start([v1]);
    expect(await waitFor(() => readLines(marker).includes('v1'))).toBe(true);
    const firstPid = readFleetState(statePath)!.procs[0].pid;

    // Crash v1 so it enters supervisor-wide backoff (onChildExit path, no ExternalRestartPolicy).
    process.kill(firstPid, 'SIGKILL');
    expect(await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'launching')).toBe(true);

    // Refresh the member's spec during backoff via reconcileGroup.
    resolution = { members: [v2], indeterminate: [] };
    const reconciled = await sup.reconcileGroup('wecom');
    expect(reconciled).toMatchObject({ status: 'reconciled', updated: [v1.name] });

    // Wait for backoff restart to fire; it must spawn v2, not stale v1.
    expect(await waitFor(() => {
      const row = readFleetState(statePath)?.procs[0];
      return !!row && row.status === 'online' && row.pid !== firstPid;
    })).toBe(true);
    expect(await waitFor(() => readLines(marker).length >= 2)).toBe(true);
    expect(readLines(marker)).toEqual(['v1', 'v2']);
    expect(readFleetState(statePath)!.procs[0].configHash).toBe('h2');
  });

  it('refuses to spawn a second child over an already live child when fleet-state is stale', async () => {
    const root = tmp();
    const marker = join(root, 'single-child.log');
    const spec = externalSpec('single-live-guard', stayScript(marker, 'boot'));
    const { sup, statePath } = createSupervisor(root);

    sup.start([spec]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const livePid = readFleetState(statePath)!.procs[0].pid;
    const liveGeneration = readFleetState(statePath)!.procs[0].generation;
    strayPids.push(livePid);

    // Simulate a stale/desynced state file so startOneBot's state check does not short-circuit.
    mutateFleetState(statePath, (cur) => {
      const row = cur.procs.find((p) => p.name === spec.name);
      if (row) { row.status = 'stopped'; row.pid = 0; }
      return cur;
    });

    expect(sup.startOneBot(spec)).toBe('already-online');
    await delay(200);

    // spawnBot must protect the live child: no second spawn, and the stale row
    // is repaired to the same owned generation instead of falsely staying stopped.
    expect(readLines(marker)).toEqual(['boot']);
    expect(pidAlive(livePid)).toBe(true);
    expect(readFleetState(statePath)!.procs[0]).toMatchObject({
      status: 'online',
      pid: livePid,
      generation: liveGeneration,
    });

    await sup.stopAll();
    expect(pidAlive(livePid)).toBe(false);
  });

  it('reports already-online and repairs stale owned rows through both start-member and legacy start-bot', async () => {
    const root = tmp();
    const marker = join(root, 'member-stale-row.log');
    const spec = externalSpec('wecom-stale-owned-row', stayScript(marker, 'boot'), { configHash: 'h1' }, { group: 'wecom' });
    const results: FleetCommandResult[] = [];
    const { sup, statePath, commandPath } = createSupervisor(root, {
      resolveGroup: () => ({ members: [spec], indeterminate: [] }),
      onMemberCommandResult: result => results.push(result),
    });
    sup.start([spec]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const original = readFleetState(statePath)!.procs[0];
    const makeStale = () => mutateFleetState(statePath, cur => {
      const row = cur.procs.find(p => p.name === spec.name)!;
      row.status = 'stopped';
      row.pid = 0;
      return cur;
    });

    makeStale();
    enqueueFleetCommand(commandPath, {
      id: 'start-member-stale-owned-row', op: 'start-member', name: spec.name,
      appId: '', botIndex: -1, at: new Date(Date.now() + 10).toISOString(),
    });
    await sup.drainCommands(readFleetCommands(commandPath));
    expect(results).toEqual([
      expect.objectContaining({ ok: true, state: 'already-online', id: 'start-member-stale-owned-row' }),
    ]);
    expect(readFleetState(statePath)!.procs[0]).toMatchObject({
      status: 'online', pid: original.pid, generation: original.generation, configHash: 'h1',
    });

    makeStale();
    enqueueFleetCommand(commandPath, {
      id: 'start-bot-stale-owned-row', op: 'start-bot', name: spec.name,
      appId: '', botIndex: -1, at: new Date().toISOString(),
    });
    await sup.drainCommands(readFleetCommands(commandPath));
    expect(readFleetCommands(commandPath)).toEqual([]);
    expect(readFleetState(statePath)!.procs[0]).toMatchObject({
      status: 'online', pid: original.pid, generation: original.generation, configHash: 'h1',
    });
    expect(readLines(marker)).toEqual(['boot']);
    expect(pidAlive(original.pid)).toBe(true);
  });

  it('converges the old generation before reporting a changed start-member definition as started', async () => {
    const root = tmp();
    const marker = join(root, 'member-new-definition.log');
    const v1 = externalSpec('wecom-new-definition', stayScript(marker, 'v1'), { configHash: 'h1' }, { group: 'wecom' });
    const v2 = externalSpec('wecom-new-definition', stayScript(marker, 'v2'), { configHash: 'h2' }, { group: 'wecom' });
    let resolution: FleetGroupResolution = { members: [v1], indeterminate: [] };
    const results: FleetCommandResult[] = [];
    const { sup, statePath, commandPath } = createSupervisor(root, {
      resolveGroup: () => resolution,
      onMemberCommandResult: result => results.push(result),
    });
    sup.start([v1]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const oldPid = readFleetState(statePath)!.procs[0].pid;
    const oldGeneration = readFleetState(statePath)!.procs[0].generation;
    mutateFleetState(statePath, cur => {
      const row = cur.procs.find(p => p.name === v1.name)!;
      row.status = 'stopped';
      row.pid = 0;
      return cur;
    });
    resolution = { members: [v2], indeterminate: [] };
    enqueueFleetCommand(commandPath, {
      id: 'start-member-new-definition', op: 'start-member', name: v1.name,
      appId: '', botIndex: -1, at: new Date(Date.now() + 10).toISOString(),
    });

    await sup.drainCommands(readFleetCommands(commandPath));

    expect(results).toEqual([
      expect.objectContaining({ ok: true, state: 'started', id: 'start-member-new-definition' }),
    ]);
    expect(await waitFor(() => readLines(marker).length === 2)).toBe(true);
    expect(readLines(marker)).toEqual(['v1', 'v2']);
    expect(await waitFor(() => !pidAlive(oldPid))).toBe(true);
    const current = readFleetState(statePath)!.procs[0];
    expect(current).toMatchObject({ status: 'online', configHash: 'h2' });
    expect(current.pid).not.toBe(oldPid);
    expect(current.generation).toBe(oldGeneration + 1);
  });

  it('converges definition changes during full start while same-definition start repairs the row', async () => {
    const root = tmp();
    const marker = join(root, 'full-start-definition.log');
    const v1 = externalSpec('full-start-definition', stayScript(marker, 'v1'), { configHash: 'h1' });
    const v2 = externalSpec('full-start-definition', stayScript(marker, 'v2'), { configHash: 'h2' });
    const { sup, statePath } = createSupervisor(root);
    sup.start([v1]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const oldPid = readFleetState(statePath)!.procs[0].pid;
    const makeStale = () => mutateFleetState(statePath, cur => {
      const row = cur.procs.find(p => p.name === v1.name)!;
      row.status = 'stopped';
      row.pid = 0;
      return cur;
    });

    makeStale();
    expect(sup.start([v1])).toBe(true);
    expect(readFleetState(statePath)!.procs[0]).toMatchObject({ status: 'online', pid: oldPid, configHash: 'h1' });
    expect(readLines(marker)).toEqual(['v1']);

    makeStale();
    expect(sup.start([v2])).toBe(true);
    expect(await waitFor(() => readLines(marker).length === 2)).toBe(true);
    expect(readLines(marker)).toEqual(['v1', 'v2']);
    expect(await waitFor(() => !pidAlive(oldPid))).toBe(true);
    const current = readFleetState(statePath)!.procs[0];
    expect(current).toMatchObject({ status: 'online', configHash: 'h2' });
    expect(current.pid).not.toBe(oldPid);
  });

  it('invalidates an in-flight definition convergence when the next full start removes the member', async () => {
    const root = tmp();
    const marker = join(root, 'full-start-remove.log');
    const v1 = externalSpec('full-start-remove', stayScript(marker, 'v1'), { configHash: 'h1' });
    const v2 = externalSpec('full-start-remove', stayScript(marker, 'v2'), { configHash: 'h2' });
    const { sup, statePath } = createSupervisor(root);
    sup.start([v1]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    mutateFleetState(statePath, cur => {
      const row = cur.procs.find(p => p.name === v1.name)!;
      row.status = 'stopped';
      row.pid = 0;
      return cur;
    });
    expect(sup.start([v2])).toBe(true);
    // Removing the member in a newer full start supersedes the old convergence,
    // even though its resolved name is absent from the new spec set.
    expect(sup.start([])).toBe(true);
    await delay(150);

    expect(readLines(marker)).toEqual(['v1']);
    const children = (sup as unknown as { children: Map<string, ChildProcess> }).children;
    expect(children.has(v1.name)).toBe(false);
    expect(readFleetState(statePath)!.procs.find(p => p.name === v1.name)?.pid ?? 0).toBe(0);
  });

  it('converges a changed definition in a deferred stagger slot', async () => {
    const root = tmp();
    const marker = join(root, 'stagger-definition.log');
    const old = externalSpec('stagger-definition', stayScript(marker, 'v1'), { configHash: 'h1' });
    const updated = externalSpec('stagger-definition', stayScript(marker, 'v2'), { configHash: 'h2' });
    const { sup, statePath } = createSupervisor(root);
    sup.start([old]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const oldPid = readFleetState(statePath)!.procs[0].pid;
    mutateFleetState(statePath, cur => {
      const row = cur.procs.find(p => p.name === old.name)!;
      row.status = 'stopped';
      row.pid = 0;
      return cur;
    });
    const first = externalSpec('stagger-first', 'process.on(\'SIGTERM\', () => process.exit(0)); setInterval(() => {}, 1000);');
    const fillers = Array.from({ length: 7 }, (_, i) => externalSpec(
      `stagger-fill-${i}`, 'process.on(\'SIGTERM\', () => process.exit(0)); setInterval(() => {}, 1000);',
    ));

    expect(sup.start([first, updated, ...fillers])).toBe(true);

    expect(await waitFor(() => readLines(marker).length === 2)).toBe(true);
    expect(readLines(marker)).toEqual(['v1', 'v2']);
    expect(await waitFor(() => !pidAlive(oldPid))).toBe(true);
    const current = readFleetState(statePath)!.procs.find(p => p.name === old.name)!;
    expect(current).toMatchObject({ status: 'online', configHash: 'h2' });
    expect(current.pid).not.toBe(oldPid);
  });

  it('does not resurrect a changed definition when an operator stops during convergence', async () => {
    const root = tmp();
    const marker = join(root, 'convergence-stop.log');
    const v1 = externalSpec('convergence-stop', stayScript(marker, 'v1'), { configHash: 'h1' });
    const v2 = externalSpec('convergence-stop', stayScript(marker, 'v2'), { configHash: 'h2' });
    const { sup, statePath } = createSupervisor(root);
    sup.start([v1]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    mutateFleetState(statePath, cur => {
      const row = cur.procs.find(p => p.name === v1.name)!;
      row.status = 'stopped';
      row.pid = 0;
      return cur;
    });
    expect(sup.start([v2])).toBe(true);
    await sup.stopOneBot(v1.name);
    await delay(150);

    expect(readLines(marker)).toEqual(['v1']);
    expect(readFleetState(statePath)!.procs[0]).toMatchObject({ status: 'stopped', pid: 0 });
  });

  it('returns false from start() after stopAll() without reclaiming supervisorPid or mutating state', async () => {
    const root = tmp();
    const marker = join(root, 'after-stop.log');
    const spec = externalSpec('reentry-guard', stayScript(marker, 'boot'));
    const { sup, statePath } = createSupervisor(root);

    expect(sup.start([spec])).toBe(true);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);

    await sup.stopAll();
    const afterStop = readFleetState(statePath)!;
    expect(afterStop.supervisorPid).toBe(0);
    expect(afterStop.procs[0]).toMatchObject({ status: 'stopped', pid: 0 });

    // Re-calling start() on a stopped supervisor must be a strict no-op.
    expect(sup.start([spec])).toBe(false);
    await delay(150);

    const afterReentry = readFleetState(statePath)!;
    expect(afterReentry.supervisorPid).toBe(0);
    expect(afterReentry.procs[0]).toMatchObject({ status: 'stopped', pid: 0 });
    expect(readLines(marker)).toEqual(['boot']);
  });

  it('clears stale backoff timers in start() so pending stop-bot and removed members do not resurrect', async () => {
    const root = tmp();
    const markerA = join(root, 'a.log');
    const markerB = join(root, 'b.log');
    const markerC = join(root, 'c.log');
    const specA = externalSpec('member-stop-pending', stayScript(markerA, 'A'));
    const specB = externalSpec('member-removed', stayScript(markerB, 'B'));
    const specC = externalSpec('member-fresh', stayScript(markerC, 'C'));
    const { sup, statePath, commandPath } = createSupervisor(root, {
      policy: { maxRestarts: 5, restartDelayMs: 250 },
    });

    sup.start([specA, specB]);
    expect(await waitFor(() => readLines(markerA).length === 1 && readLines(markerB).length === 1)).toBe(true);

    const pidA = readFleetState(statePath)!.procs.find((p) => p.name === specA.name)!.pid;
    const pidB = readFleetState(statePath)!.procs.find((p) => p.name === specB.name)!.pid;
    process.kill(pidA, 'SIGKILL');
    process.kill(pidB, 'SIGKILL');
    expect(await waitFor(() => {
      const procs = readFleetState(statePath)?.procs ?? [];
      return procs.every((p) => p.status === 'launching' && p.pid === 0);
    })).toBe(true);

    // Enqueue a pending stop-bot for A, and remove B from the desired fleet set.
    enqueueFleetCommand(commandPath, {
      id: 'stop-a-during-backoff',
      op: 'stop-bot',
      name: specA.name,
      appId: '',
      botIndex: -1,
      at: new Date().toISOString(),
    });

    sup.start([specA, specC]);
    expect(await waitFor(() => readLines(markerC).length === 1)).toBe(true);

    // Wait well past the 250ms backoff window: neither A nor B may resurrect.
    await delay(550);
    expect(readLines(markerA)).toEqual(['A']);
    expect(readLines(markerB)).toEqual(['B']);
    expect(readLines(markerC)).toEqual(['C']);
    const procs = readFleetState(statePath)!.procs;
    expect(procs.find((p) => p.name === specA.name)).toMatchObject({ status: 'stopped', pid: 0 });
    expect(procs.find((p) => p.name === specB.name)).toBeUndefined();
    expect(procs.find((p) => p.name === specC.name)?.status).toBe('online');
  });
});

describe('FleetSupervisor stop-window deferred starts', () => {
  type Entry = 'direct' | 'full' | 'member';
  type PolicyKind = 'default' | 'autorestart-false' | 'no-restart-policy';

  async function assertStopWindowStart(entry: Entry, policyKind: PolicyKind, ordinaryStop = false): Promise<void> {
    const root = tmp();
    const marker = join(root, `${entry}-${policyKind}-stop-window.log`);
    const termSignal = join(root, 'term.signal');
    const releaseFile = join(root, 'release');
    const behavior = policyKind === 'autorestart-false'
      ? { autorestart: false as const }
      : policyKind === 'no-restart-policy'
        ? {
          restartPolicy: {
            noRestartExitCodes: [0], initialDelayMs: 20, maxDelayMs: 40, stableRunMs: 10_000,
          },
        }
        : {};
    const name = `${entry}-${policyKind}-stop-window`;
    const v1 = externalSpec(name, heldTermScript(marker, 'v1', termSignal, releaseFile), {
      killTimeoutMs: 10_000, configHash: 'h1', ...behavior,
    }, { group: 'wecom' });
    const v2 = externalSpec(name, heldTermScript(marker, 'v2', termSignal, releaseFile), {
      killTimeoutMs: 10_000, configHash: 'h2', ...behavior,
    }, { group: 'wecom' });
    let resolution: FleetGroupResolution = { members: [v1], indeterminate: [] };
    const results: FleetCommandResult[] = [];
    const { sup, statePath, commandPath } = createSupervisor(root, {
      resolveGroup: () => resolution,
      onMemberCommandResult: result => results.push(result),
    });
    sup.start([v1]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const original = readFleetState(statePath)!.procs[0];
    let stopPromise: Promise<void> | undefined;
    let drainPromise: Promise<void> | undefined;
    if (ordinaryStop) {
      stopPromise = sup.stopOneBot(name);
    } else {
      mutateFleetState(statePath, cur => {
        const row = cur.procs.find(p => p.name === name)!;
        row.status = 'stopped';
        row.pid = 0;
        return cur;
      });
      resolution = { members: [v2], indeterminate: [] };
      expect(sup.start([v2])).toBe(true);
    }
    expect(await waitFor(() => existsSync(termSignal))).toBe(true);

    if (entry === 'direct') {
      expect(sup.startOneBot(v1)).toBe('deferred');
    } else if (entry === 'full') {
      resolution = { members: [v1], indeterminate: [] };
      expect(sup.start([v1])).toBe(true);
    } else {
      resolution = { members: [v1], indeterminate: [] };
      enqueueFleetCommand(commandPath, {
        id: `start-member-stop-window-${policyKind}`, op: 'start-member', name,
        appId: '', botIndex: -1, at: new Date(Date.now() + 10).toISOString(),
      });
      drainPromise = sup.drainCommands(readFleetCommands(commandPath));
    }

    const internal = sup as unknown as {
      explicitStop: Set<string>;
      deferredStarts: Map<string, unknown>;
      ownedStopFlights: Map<string, { generation: number | undefined }>;
      restartTimers: Map<string, unknown>;
      children: Map<string, ChildProcess>;
    };
    expect(internal.deferredStarts.has(name)).toBe(true);
    expect(internal.ownedStopFlights.get(name)?.generation).toBe(original.generation);
    expect(internal.explicitStop.has(name)).toBe(true);

    writeFileSync(releaseFile, 'go');
    if (stopPromise) await stopPromise;
    if (drainPromise) await drainPromise;

    expect(await waitFor(() => readLines(marker).length === 2)).toBe(true);
    expect(readLines(marker)).toEqual(['v1', 'v1']);
    expect(await waitFor(() => !pidAlive(original.pid))).toBe(true);
    const current = readFleetState(statePath)!.procs.find(p => p.name === name)!;
    expect(current).toMatchObject({ status: 'online', configHash: 'h1', restarts: 0 });
    expect(current.pid).not.toBe(original.pid);
    expect(current.generation).toBeGreaterThan(original.generation);
    expect(internal.children.size).toBe(1);
    expect(internal.restartTimers.size).toBe(0);
    expect(internal.deferredStarts.size).toBe(0);
    expect(internal.ownedStopFlights.size).toBe(0);
    if (entry === 'member') {
      expect(results).toEqual([
        expect.objectContaining({ ok: true, state: 'started', id: `start-member-stop-window-${policyKind}` }),
      ]);
      expect(readFleetCommands(commandPath)).toEqual([]);
    }
  }

  for (const entry of ['direct', 'full', 'member'] as const) {
    for (const policy of ['autorestart-false', 'no-restart-policy'] as const) {
      it(`queues ${entry} start through convergence with ${policy}`, async () => {
        await assertStopWindowStart(entry, policy);
      });
    }
  }

  it('queues direct start behind an ordinary stop with autorestart=false', async () => {
    await assertStopWindowStart('direct', 'autorestart-false', true);
  });

  it('does not double-spawn a queued start behind an ordinary stop with default autorestart', async () => {
    await assertStopWindowStart('direct', 'default', true);
  });

  for (const policy of ['default', 'autorestart-false', 'no-restart-policy'] as const) {
    it(`queues full start behind an ordinary stop with ${policy}`, async () => {
      await assertStopWindowStart('full', policy, true);
    });
  }

  for (const kind of ['member', 'upsert'] as const) {
    it(`keeps a deferred ${kind} request pending through stop EPERM until changed definition starts`, async () => {
      const root = tmp();
      const marker = join(root, `eperm-${kind}-definition.log`);
      const v1 = externalSpec(`eperm-${kind}-definition`, stayScript(marker, 'v1'), {
        killTimeoutMs: 0, configHash: 'h1',
      }, { group: 'wecom' });
      const v2 = externalSpec(`eperm-${kind}-definition`, stayScript(marker, 'v2'), {
        killTimeoutMs: 0, configHash: 'h2',
      }, { group: 'wecom' });
      let resolution: FleetGroupResolution = { members: [v1], indeterminate: [] };
      const results: FleetCommandResult[] = [];
      const { sup, statePath, commandPath } = createSupervisor(root, {
        resolveGroup: () => resolution,
        onMemberCommandResult: result => results.push(result),
      });
      sup.start([v1]);
      expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
      const original = readFleetState(statePath)!.procs[0];
      resolution = { members: [v2], indeterminate: [] };
      expect((await sup.reconcileGroup('wecom')).updated).toEqual([v1.name]);

      const originalKill = ChildProcess.prototype.kill;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      ChildProcess.prototype.kill = function (this: ChildProcess, signal?: NodeJS.Signals | number) {
        if (this.pid === original.pid && (signal === 'SIGTERM' || signal === 'SIGKILL')) {
          this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
          return false;
        }
        return originalKill.call(this, signal);
      };
      let operation: Promise<void>;
      let settled = false;
      try {
        const stopPromise = sup.stopOneBot(v1.name);
        const rejection = expect(stopPromise).rejects.toThrow('stop not confirmed');
        if (kind === 'member') {
          enqueueFleetCommand(commandPath, {
            id: 'start-member-eperm-definition', op: 'start-member', name: v1.name,
            appId: '', botIndex: -1, at: new Date(Date.now() + 10).toISOString(),
          });
          operation = sup.drainCommands(readFleetCommands(commandPath));
        } else {
          operation = sup.upsertExternal(v2);
        }
        void operation.then(() => { settled = true; }, () => { settled = true; });
        await vi.advanceTimersByTimeAsync(5_500);
        await rejection;
        expect(settled).toBe(false);
        // The deferred replacement gets its own failed stop flight first. Only
        // after that rejection does convergence schedule its 1s retry.
        await vi.advanceTimersByTimeAsync(5_000);
        expect(settled).toBe(false);

        ChildProcess.prototype.kill = originalKill;
        await vi.advanceTimersByTimeAsync(1_000);
        await operation;
        expect(settled).toBe(true);
      } finally {
        ChildProcess.prototype.kill = originalKill;
        vi.useRealTimers();
      }

      expect(await waitFor(() => readLines(marker).length === 2)).toBe(true);
      expect(readLines(marker)).toEqual(['v1', 'v2']);
      const current = readFleetState(statePath)!.procs.find(p => p.name === v1.name)!;
      expect(current).toMatchObject({ status: 'online', configHash: 'h2' });
      expect(current.pid).not.toBe(original.pid);
      expect(current.generation).toBe(original.generation + 1);
      if (kind === 'member') {
        expect(results).toEqual([
          expect.objectContaining({ ok: true, state: 'started', id: 'start-member-eperm-definition' }),
        ]);
      }
    });
  }

  it('invalidates a deferred start when a newer stop supersedes it before the old generation exits', async () => {
    const root = tmp();
    const marker = join(root, 'deferred-stop-superseded.log');
    const termSignal = join(root, 'term.signal');
    const releaseFile = join(root, 'release');
    const spec = externalSpec('deferred-stop-superseded', heldTermScript(marker, 'v1', termSignal, releaseFile), {
      autorestart: false, killTimeoutMs: 10_000,
    });
    const { sup, statePath } = createSupervisor(root);
    sup.start([spec]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const original = readFleetState(statePath)!.procs[0];
    const internal = sup as unknown as {
      children: Map<string, ChildProcess>;
      deferredStarts: Map<string, unknown>;
      restartTimers: Map<string, unknown>;
    };
    const firstStop = sup.stopOneBot(spec.name);
    expect(await waitFor(() => existsSync(termSignal))).toBe(true);
    // Capture the pending request now, but release the child before asserting.
    const startResult = sup.startOneBot(spec);
    const wasQueued = internal.deferredStarts.has(spec.name);
    // The newer stop shares the same owned flight but supersedes the queued start.
    const newerStop = sup.stopOneBot(spec.name);
    writeFileSync(releaseFile, 'go');
    await Promise.all([firstStop, newerStop]);

    expect(startResult).toBe('deferred');
    expect(wasQueued).toBe(true);
    expect(await waitFor(() => !pidAlive(original.pid))).toBe(true);
    expect(readLines(marker)).toEqual(['v1']);
    expect(readFleetState(statePath)!.procs[0]).toMatchObject({
      status: 'stopped', pid: 0, generation: original.generation,
    });
    expect(internal.children.size).toBe(0);
    expect(internal.deferredStarts.size).toBe(0);
    expect(internal.restartTimers.size).toBe(0);
  });
});

describe('FleetSupervisor automatic spawn failure containment', () => {
  async function assertCrashRetryContainsSyncFailure(restartPolicy?: ExternalRestartPolicy): Promise<void> {
    const root = tmp();
    const name = restartPolicy ? 'policy-sync-spawn-failure' : 'crash-sync-spawn-failure';
    const marker = join(root, `${name}.log`);
    const policyExtra = restartPolicy ? { restartPolicy } : {};
    const initial = externalSpec(name, stayScript(marker, 'boot'), { configHash: 'h1', ...policyExtra }, { group: 'wecom' });
    const malformed = externalSpec(name, '', { command: 'bad\0command', configHash: 'bad', ...policyExtra }, { group: 'wecom' });
    const recovered = externalSpec(name, stayScript(marker, 'recovered'), { configHash: 'h2', ...policyExtra }, { group: 'wecom' });
    let resolution: FleetGroupResolution = { members: [initial], indeterminate: [] };
    const { sup, statePath } = createSupervisor(root, {
      policy: { maxRestarts: 5, restartDelayMs: 50 },
      resolveGroup: () => resolution,
    });
    sup.start([initial]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    process.kill(readFleetState(statePath)!.procs[0].pid, 'SIGKILL');
    expect(await waitFor(() => {
      const row = readFleetState(statePath)?.procs[0];
      return row?.status === 'launching' && row.restarts === 1;
    })).toBe(true);

    resolution = { members: [malformed], indeterminate: [] };
    expect((await sup.reconcileGroup('wecom')).updated).toEqual([name]);
    expect(await waitFor(() => {
      const row = readFleetState(statePath)?.procs[0];
      return row?.status === 'launching' && row.restarts >= 2;
    })).toBe(true);
    expect(readLines(marker)).toEqual(['boot']);

    // A synchronous admission failure feeds the same bounded decision as a
    // crash. A later good definition can therefore recover on the pending retry.
    resolution = { members: [recovered], indeterminate: [] };
    expect((await sup.reconcileGroup('wecom')).updated).toEqual([name]);
    expect(await waitFor(() => readLines(marker).length === 2)).toBe(true);
    expect(readLines(marker)).toEqual(['boot', 'recovered']);
    const recoveredRow = readFleetState(statePath)!.procs[0];
    expect(recoveredRow).toMatchObject({ status: 'online', configHash: 'h2' });
    expect(recoveredRow.restarts).toBeGreaterThanOrEqual(2);
  }

  it('contains synchronous spawn failures on the supervisor-wide crash backoff and retries durably', async () => {
    await assertCrashRetryContainsSyncFailure();
  });

  it('contains synchronous spawn failures on the external policy backoff and retries durably', async () => {
    await assertCrashRetryContainsSyncFailure({
      noRestartExitCodes: [42], initialDelayMs: 50, maxDelayMs: 50, stableRunMs: 10_000,
    });
  });

  it('contains synchronous failures from the orphan 100ms deferral and saturates into cooldown', async () => {
    const root = tmp();
    const orphanPid = 888_003;
    const runtime: FleetProcessIdentityRuntime = {
      ...fleetProcessIdentityRuntime,
      pidExists: pid => pid === orphanPid || fleetProcessIdentityRuntime.pidExists(pid),
    };
    const { sup, statePath } = createSupervisor(root, {
      policy: { maxRestarts: 2, restartDelayMs: 40, restartCooldownMs: 1_000, resetAfterMs: 100 },
      processIdentityRuntime: runtime,
    });
    sup.start([]);
    vi.useFakeTimers();
    try {
      const spec = externalSpec('orphan-sync-failure', 'setInterval(() => {}, 1000);');
      const malformed = externalSpec(spec.name, '', { command: 'bad\0command' });
      mutateFleetState(statePath, cur => {
        const row = freshProc(spec.name, '', orphanPid, new Date().toISOString());
        row.startedAt = new Date(Date.now() - 1_000).toISOString();
        cur.procs.push(row);
        return cur;
      });
      const internal = sup as unknown as {
        orphanStops: Map<string, Promise<void>>;
        knownSpecs: Map<string, FleetBotSpec>;
      };
      internal.orphanStops.set(spec.name, new Promise<void>(() => {}));
      expect(sup.startOneBot(spec)).toBe('deferred');
      expect(vi.getTimerCount()).toBe(1);

      internal.orphanStops.delete(spec.name);
      internal.knownSpecs.set(spec.name, malformed);
      mutateFleetState(statePath, cur => {
        const row = cur.procs.find(p => p.name === spec.name)!;
        row.status = 'launching';
        row.pid = 0;
        return cur;
      });
      vi.advanceTimersByTime(100);
      expect(readFleetState(statePath)!.procs[0]).toMatchObject({ status: 'launching', pid: 0, restarts: 1 });
      expect(vi.getTimerCount()).toBe(1);

      vi.advanceTimersByTime(40);
      expect(readFleetState(statePath)!.procs[0].restarts).toBe(2);
      vi.advanceTimersByTime(40);
      expect(readFleetState(statePath)!.procs[0].restarts).toBe(2);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(999);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(1);
      expect(readFleetState(statePath)!.procs[0].restarts).toBe(2);
      expect(vi.getTimerCount()).toBe(1);
      await sup.stopAll();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reset an external policy streak from the previous incarnation stable time', async () => {
    const root = tmp();
    const orphanPid = 888_004;
    const runtime: FleetProcessIdentityRuntime = {
      ...fleetProcessIdentityRuntime,
      pidExists: pid => pid === orphanPid || fleetProcessIdentityRuntime.pidExists(pid),
    };
    const { sup, statePath } = createSupervisor(root, { processIdentityRuntime: runtime });
    sup.start([]);
    vi.useFakeTimers();
    try {
      const baseTime = Date.now();
      const restartPolicy: ExternalRestartPolicy = {
        noRestartExitCodes: [], initialDelayMs: 40, maxDelayMs: 100, stableRunMs: 50,
      };
      const spec = externalSpec('policy-stable-sync-failure', 'setInterval(() => {}, 1000);', { restartPolicy });
      const malformed = externalSpec(spec.name, '', { command: 'bad\0command', restartPolicy });
      mutateFleetState(statePath, cur => {
        const row = freshProc(spec.name, '', orphanPid, new Date(baseTime - 1_000).toISOString());
        row.restarts = 1;
        cur.procs.push(row);
        return cur;
      });
      const internal = sup as unknown as {
        orphanStops: Map<string, Promise<void>>;
        knownSpecs: Map<string, FleetBotSpec>;
        policySpawnedAt: Map<string, number>;
      };
      internal.policySpawnedAt.set(spec.name, baseTime - 1_000);
      internal.orphanStops.set(spec.name, new Promise<void>(() => {}));
      expect(sup.startOneBot(spec)).toBe('deferred');
      internal.orphanStops.delete(spec.name);
      internal.knownSpecs.set(spec.name, malformed);
      mutateFleetState(statePath, cur => {
        const row = cur.procs.find(p => p.name === spec.name)!;
        row.status = 'launching';
        row.pid = 0;
        return cur;
      });

      vi.advanceTimersByTime(100);
      expect(readFleetState(statePath)!.procs[0].restarts).toBe(2);
      expect(internal.policySpawnedAt.has(spec.name)).toBe(false);
      vi.advanceTimersByTime(80);
      expect(readFleetState(statePath)!.procs[0].restarts).toBe(3);
      vi.advanceTimersByTime(100);
      expect(readFleetState(statePath)!.procs[0].restarts).toBe(4);
      expect(vi.getTimerCount()).toBe(1);
      await sup.stopAll();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('contains synchronous failures from the maintenance 1000ms deferral and keeps a retry', async () => {
    const root = tmp();
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const controlPath = join(dataDir, 'feedback-maintenance.json');
    writeFileSync(controlPath, JSON.stringify({
      migrationId: 'test', state: 'frozen', generation: 1, participants: [], blockers: [],
    }));
    const { sup, statePath } = createSupervisor(root, {
      daemonEnv: { SESSION_DATA_DIR: dataDir },
      daemonNodeArgs: ['bad\0argument'],
      policy: { maxRestarts: 3, restartDelayMs: 100 },
    });
    sup.start([]);
    vi.useFakeTimers();
    try {
      const spec: FleetBotSpec = { name: 'botmux-0', appId: 'cli_a', botIndex: 0 };
      expect(sup.startOneBot(spec)).toBe('deferred');
      expect(vi.getTimerCount()).toBe(1);
      unlinkSync(controlPath);
      vi.advanceTimersByTime(1_000);
      expect(readFleetState(statePath)!.procs[0]).toMatchObject({ status: 'launching', pid: 0, restarts: 1 });
      expect(vi.getTimerCount()).toBe(1);
      await sup.stopAll();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('FleetSupervisor log FD leak protection and policySpawnedAt cleanup', () => {
  it('closes opened log FDs in finally when spawn() throws synchronously', () => {
    const root = tmp();
    const logDir = join(root, 'logs');
    const { sup } = createSupervisor(root, { logDir });
    sup.start([]);

    const before = openFdCount();
    const badSpec: FleetBotSpec = {
      name: 'bad-nul-command',
      appId: '',
      botIndex: 0,
      logBaseName: 'bad-nul',
      external: { command: 'invalid\0binary' },
    };

    // Warm up log directory creation once, then assert repeated sync spawn errors leak 0 FDs.
    expect(() => sup.startOneBot(badSpec)).toThrow();
    const baseline = openFdCount();
    const attempts = 20;
    for (let i = 0; i < attempts; i++) {
      expect(() => sup.startOneBot(badSpec)).toThrow();
    }
    const after = openFdCount();

    expect(existsSync(join(logDir, 'bad-nul-out.log'))).toBe(true);
    expect(existsSync(join(logDir, 'bad-nul-err.log'))).toBe(true);
    if (before !== undefined && baseline !== undefined && after !== undefined) {
      // Without try/finally closeSync, 20 failed spawns leak 40 FDs (outFd + errFd each).
      expect(after - baseline).toBeLessThan(6);
    }
  });

  it('clears policySpawnedAt on markStopped, removeExternal, and stopAll', async () => {
    const root = tmp();
    const marker = join(root, 'policy-clean.log');
    const policy: ExternalRestartPolicy = {
      noRestartExitCodes: [42],
      initialDelayMs: 50,
      maxDelayMs: 100,
      stableRunMs: 10_000,
    };
    const parkedSpec = externalSpec('policy-parked', 'process.exit(42);', { restartPolicy: policy });
    const removedSpec = externalSpec('policy-removed', stayScript(marker, 'rem'), { restartPolicy: policy });
    const stoppedAllSpec = externalSpec('policy-stopall', stayScript(marker, 'all'), { restartPolicy: policy });
    const { sup, statePath } = createSupervisor(root);
    const policyMap = (sup as unknown as { policySpawnedAt: Map<string, number> }).policySpawnedAt;

    sup.start([parkedSpec, removedSpec, stoppedAllSpec]);
    expect(await waitFor(() => readFleetState(statePath)?.procs.find((p) => p.name === parkedSpec.name)?.status === 'errored')).toBe(true);
    expect(await waitFor(() => readLines(marker).includes('rem') && readLines(marker).includes('all'))).toBe(true);

    // markStopped (via no-restart exit code) cleared parkedSpec's timestamp.
    expect(policyMap.has(parkedSpec.name)).toBe(false);
    expect(policyMap.has(removedSpec.name)).toBe(true);
    expect(policyMap.has(stoppedAllSpec.name)).toBe(true);

    // removeExternal clears removedSpec's timestamp.
    await sup.removeExternal(removedSpec.name);
    expect(policyMap.has(removedSpec.name)).toBe(false);
    expect(policyMap.has(stoppedAllSpec.name)).toBe(true);

    // stopAll clears remaining policySpawnedAt entries.
    await sup.stopAll();
    expect(policyMap.size).toBe(0);
  });
});

describe('FleetSupervisor stopOne, stopOneBot, and stopAll hardening', () => {
  it('settles stopOneBot promptly on an ENOENT child (pid === undefined) without hanging killTimeoutMs and cleans up state', async () => {
    const root = tmp();
    const { sup, statePath } = createSupervisor(root, { killTimeoutMs: 49_000 });
    sup.start([]);

    const badSpec: FleetBotSpec = {
      name: 'enoent-member',
      appId: '',
      botIndex: -1,
      external: { command: join(root, 'no-such-executable-anywhere'), killTimeoutMs: 49_000 },
    };

    sup.startOneBot(badSpec);
    const startedAt = Date.now();
    await sup.stopOneBot(badSpec.name);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(3_000);
    expect(readFleetState(statePath)?.procs.find((p) => p.name === badSpec.name)).toMatchObject({
      status: 'stopped',
      pid: 0,
    });
    const internal = sup as unknown as {
      children: Map<string, ChildProcess>;
      explicitStop: Set<string>;
      liveGeneration: Map<string, number>;
    };
    expect(internal.children.has(badSpec.name)).toBe(false);
    expect(internal.explicitStop.has(badSpec.name)).toBe(false);
    expect(internal.liveGeneration.has(badSpec.name)).toBe(false);
  });

  it('cleans up children, explicitStop, liveGeneration, and marks stopped when stopOne resolves before onChildExit runs', async () => {
    const root = tmp();
    const marker = join(root, 'close-first.log');
    const spec = externalSpec('close-before-exit', stayScript(marker, 'run'), { killTimeoutMs: 10_000 });
    const { sup, statePath } = createSupervisor(root);

    sup.start([spec]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const pid = readFleetState(statePath)!.procs[0].pid;
    strayPids.push(pid);

    const internal = sup as unknown as {
      children: Map<string, ChildProcess>;
      explicitStop: Set<string>;
      liveGeneration: Map<string, number>;
    };
    const child = internal.children.get(spec.name)!;
    const origKill = ChildProcess.prototype.kill;
    ChildProcess.prototype.kill = function (this: ChildProcess) {
      // Emit 'close' without emitting 'exit' so stopOne resolves while
      // onChildExit has not yet run.
      this.emit('close', 0, null);
      return true;
    };
    try {
      await sup.stopOneBot(spec.name);
      expect(internal.children.has(spec.name)).toBe(false);
      expect(internal.explicitStop.has(spec.name)).toBe(false);
      expect(internal.liveGeneration.has(spec.name)).toBe(false);
      expect(readFleetState(statePath)?.procs.find((p) => p.name === spec.name)).toMatchObject({
        status: 'stopped',
        pid: 0,
      });
    } finally {
      ChildProcess.prototype.kill = origKill;
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('clears explicitStop when stopOneBot fails so a subsequent crash still self-heals, and removes stopOne listeners', async () => {
    const root = tmp();
    const marker = join(root, 'self-heal.log');
    const spec = externalSpec('eperm-self-heal', stayScript(marker, 'run'), { killTimeoutMs: 0 });
    const { sup, statePath } = createSupervisor(root, {
      policy: { maxRestarts: 5, restartDelayMs: 50 },
    });

    sup.start([spec]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const firstPid = readFleetState(statePath)!.procs[0].pid;
    strayPids.push(firstPid);
    const child = (sup as unknown as { children: Map<string, ChildProcess> }).children.get(spec.name)!;
    const baseExitListeners = child.listenerCount('exit');
    const baseCloseListeners = child.listenerCount('close');
    const baseErrorListeners = child.listenerCount('error');

    const origKill = ChildProcess.prototype.kill;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    ChildProcess.prototype.kill = function (this: ChildProcess) {
      this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
      return false;
    };
    try {
      const stopPromise = sup.stopOneBot(spec.name);
      const rejection = expect(stopPromise).rejects.toThrow('stop not confirmed');
      await vi.advanceTimersByTimeAsync(5_500);
      await rejection;

      const afterFirstExit = child.listenerCount('exit');
      const afterFirstClose = child.listenerCount('close');
      const afterFirstError = child.listenerCount('error');
      expect(afterFirstExit).toBe(baseExitListeners);
      expect(afterFirstClose).toBe(baseCloseListeners);
      expect(afterFirstError).toBeLessThanOrEqual(baseErrorListeners);

      // A second failed stop must not accumulate any leaked listeners either.
      const stopPromise2 = sup.stopOneBot(spec.name);
      const rejection2 = expect(stopPromise2).rejects.toThrow('stop not confirmed');
      await vi.advanceTimersByTimeAsync(5_500);
      await rejection2;

      expect(child.listenerCount('exit')).toBe(afterFirstExit);
      expect(child.listenerCount('close')).toBe(afterFirstClose);
      expect(child.listenerCount('error')).toBe(afterFirstError);
    } finally {
      ChildProcess.prototype.kill = origKill;
      vi.useRealTimers();
    }

    // Because explicitStop was rolled back on stop failure, crashing the still-live
    // child must self-heal into a fresh generation rather than staying permanently stopped.
    process.kill(firstPid, 'SIGKILL');
    expect(await waitFor(() => {
      const row = readFleetState(statePath)?.procs[0];
      return !!row && row.status === 'online' && row.pid !== firstPid && row.restarts >= 1;
    })).toBe(true);
    expect(await waitFor(() => readLines(marker).length >= 2)).toBe(true);
    strayPids.push(readFleetState(statePath)!.procs[0].pid);
  });

  it('stopAll settles all children, marks stopped ones stopped, preserves failed live ones, clears supervisorPid, then rethrows', async () => {
    const root = tmp();
    const markerHealthy = join(root, 'healthy.log');
    const markerStuck = join(root, 'stuck.log');
    const healthySpec = externalSpec('healthy-child', stayScript(markerHealthy, 'H'), { killTimeoutMs: 2_000 });
    const stuckSpec = externalSpec('stuck-child', stayScript(markerStuck, 'S'), { killTimeoutMs: 0 });
    const { sup, statePath } = createSupervisor(root);

    sup.start([healthySpec, stuckSpec]);
    expect(await waitFor(() => readLines(markerHealthy).length === 1 && readLines(markerStuck).length === 1)).toBe(true);

    const healthyPid = readFleetState(statePath)!.procs.find((p) => p.name === healthySpec.name)!.pid;
    const stuckPid = readFleetState(statePath)!.procs.find((p) => p.name === stuckSpec.name)!.pid;
    strayPids.push(healthyPid, stuckPid);

    const origKill = ChildProcess.prototype.kill;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    ChildProcess.prototype.kill = function (this: ChildProcess, signal?: NodeJS.Signals | number) {
      if (this.pid === stuckPid) {
        this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
        return false;
      }
      return origKill.call(this, signal);
    };
    try {
      const stopAllPromise = sup.stopAll();
      const rejection = expect(stopAllPromise).rejects.toThrow(`stop not confirmed for ${stuckSpec.name}`);
      await vi.advanceTimersByTimeAsync(5_500);
      await rejection;

      const state = readFleetState(statePath)!;
      expect(state.supervisorPid).toBe(0);
      expect(state.procs.find((p) => p.name === healthySpec.name)).toMatchObject({ status: 'stopped', pid: 0 });
      expect(state.procs.find((p) => p.name === stuckSpec.name)).toMatchObject({ status: 'online', pid: stuckPid });
      expect(pidAlive(stuckPid)).toBe(true);
    } finally {
      ChildProcess.prototype.kill = origKill;
      vi.useRealTimers();
    }
    // stopAll counts a zombie as gone; kill(0) still sees it until Node reaps it.
    expect(await waitFor(() => !pidAlive(healthyPid))).toBe(true);

    // A retry after the EPERM fault clears stops the remaining child cleanly.
    await sup.stopAll();
    expect(await waitFor(() => !pidAlive(stuckPid))).toBe(true);
    expect(readFleetState(statePath)!.procs.find((p) => p.name === stuckSpec.name)).toMatchObject({
      status: 'stopped',
      pid: 0,
    });
  });
});

describe('FleetSupervisor retireUnowned SIGKILL escalation order', () => {
  it('still sends SIGKILL and grants the 5s confirmation window after a large clock jump instead of skipping SIGKILL', async () => {
    const root = tmp();
    const orphanPid = 888_001;
    const orphanStart = 'v2:888001:1700000000';
    const marker = join(root, 'respawned.log');
    const spec = externalSpec('orphan-clock-jump', stayScript(marker, 'new'), { killTimeoutMs: 1_000 });
    const orphanCmd = `${spec.external!.command} ${spec.external!.args!.join(' ')}`;

    let orphanAlive = true;
    const signals: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = [];
    const runtime: FleetProcessIdentityRuntime = {
      ...fleetProcessIdentityRuntime,
      readIdentityAndCommandLine: undefined,
      pidExists: (pid) => (pid === orphanPid ? orphanAlive : fleetProcessIdentityRuntime.pidExists(pid)),
      readIdentity: (pid, existing) => (pid === orphanPid
        ? (orphanAlive ? orphanStart : undefined)
        : fleetProcessIdentityRuntime.readIdentity(pid, existing)),
      readCommandLine: (pid) => (pid === orphanPid
        ? (orphanAlive ? orphanCmd : undefined)
        : fleetProcessIdentityRuntime.readCommandLine(pid)),
      readPidNamespace: (pid) => (pid === orphanPid
        ? fleetProcessIdentityRuntime.readPidNamespace(process.pid)
        : fleetProcessIdentityRuntime.readPidNamespace(pid)),
    };

    const { sup, statePath } = createSupervisor(root, {
      killTimeoutMs: 1_000,
      processIdentityRuntime: runtime,
    });
    writeFleetState(statePath, {
      supervisorPid: 0,
      supervisorStartedAt: 'prior',
      procs: [{
        ...freshProc(spec.name, '', orphanPid, 'T'),
        processStart: orphanStart,
        pidNamespace: fleetProcessIdentityRuntime.readPidNamespace(process.pid),
      }],
    });

    const baseTime = 1_700_000_000_000;
    const origProcessKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === orphanPid) {
        if (signal === 0) {
          if (orphanAlive) return true;
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
        }
        signals.push({ pid, signal });
        if (signal === 'SIGKILL') orphanAlive = false;
        return true;
      }
      return origProcessKill(pid, signal as never);
    });
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    try {
      sup.start([spec]);
      // SIGTERM has been issued immediately on inspection.
      expect(signals).toEqual([{ pid: orphanPid, signal: 'SIGTERM' }]);

      // Simulate a host sleep / event loop freeze jumping 60s past killAt + 5s
      // BEFORE the next 50ms poll runs.
      vi.setSystemTime(baseTime + 60_000);
      await vi.advanceTimersByTimeAsync(150);

      // Must escalate to SIGKILL (never throw timeout skipping SIGKILL) and retire cleanly.
      expect(signals).toEqual([
        { pid: orphanPid, signal: 'SIGTERM' },
        { pid: orphanPid, signal: 'SIGKILL' },
      ]);
      expect(orphanAlive).toBe(false);
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
      vi.setSystemTime();
    }
  });

  it('starts the 5s hard deadline from SIGKILL dispatch and rejects if the unowned process still refuses to exit', async () => {
    const root = tmp();
    const orphanPid = 888_002;
    const orphanStart = 'v2:888002:1700000000';
    const spec = externalSpec('orphan-unkillable', 'setInterval(() => {}, 1000);', { killTimeoutMs: 1_000 });
    const orphanCmd = `${spec.external!.command} ${spec.external!.args!.join(' ')}`;

    const signals: Array<NodeJS.Signals | number | undefined> = [];
    const runtime: FleetProcessIdentityRuntime = {
      ...fleetProcessIdentityRuntime,
      readIdentityAndCommandLine: undefined,
      pidExists: (pid) => (pid === orphanPid ? true : fleetProcessIdentityRuntime.pidExists(pid)),
      readIdentity: (pid, existing) => (pid === orphanPid ? orphanStart : fleetProcessIdentityRuntime.readIdentity(pid, existing)),
      readCommandLine: (pid) => (pid === orphanPid ? orphanCmd : fleetProcessIdentityRuntime.readCommandLine(pid)),
      readPidNamespace: (pid) => (pid === orphanPid
        ? fleetProcessIdentityRuntime.readPidNamespace(process.pid)
        : fleetProcessIdentityRuntime.readPidNamespace(pid)),
    };

    const { sup, statePath } = createSupervisor(root, {
      killTimeoutMs: 1_000,
      processIdentityRuntime: runtime,
    });
    writeFleetState(statePath, {
      supervisorPid: 0,
      supervisorStartedAt: 'prior',
      procs: [{
        ...freshProc(spec.name, '', orphanPid, 'T'),
        processStart: orphanStart,
        pidNamespace: fleetProcessIdentityRuntime.readPidNamespace(process.pid),
      }],
    });
    (sup as unknown as { knownSpecs: Map<string, FleetBotSpec> }).knownSpecs.set(spec.name, spec);

    const baseTime = 1_700_000_000_000;
    const origProcessKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === orphanPid) {
        if (signal === 0) return true;
        signals.push(signal);
        // The hard deadline must start AFTER dispatch returns, not at the
        // pre-dispatch poll timestamp. Simulate a host pause inside signalling.
        if (signal === 'SIGKILL') vi.setSystemTime(baseTime + 70_000);
        return true;
      }
      return origProcessKill(pid, signal as never);
    });
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    try {
      const stopPromise = sup.stopOneBot(spec.name);
      let settled: 'pending' | 'resolved' | 'rejected' = 'pending';
      let errorMsg = '';
      stopPromise.then(
        () => { settled = 'resolved'; },
        (err) => { settled = 'rejected'; errorMsg = err instanceof Error ? err.message : String(err); },
      );

      expect(signals).toEqual(['SIGTERM']);

      // Jump 60s ahead: SIGKILL must fire, and the 5s window begins NOW (not already expired).
      vi.setSystemTime(baseTime + 60_000);
      await vi.advanceTimersByTimeAsync(100);
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(settled).toBe('pending');

      // Advance 4.5s after SIGKILL dispatch (base + 70s): still within the window.
      vi.setSystemTime(baseTime + 74_500);
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe('pending');

      // Cross 5s after SIGKILL dispatch: now it rejects with stop not confirmed.
      vi.setSystemTime(baseTime + 75_100);
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe('rejected');
      expect(errorMsg).toContain(`stop not confirmed for unowned ${spec.name}`);
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
      vi.setSystemTime();
    }
  });
});

describe('FleetSupervisor command queue boundary guards', () => {
  it('converts synchronous startOneBot errors inside applyMemberCommand into spawn_failed, notifies, acks, and continues draining', async () => {
    const root = tmp();
    const marker = join(root, 'member-good.log');
    const results: FleetCommandResult[] = [];
    const badSpec: FleetBotSpec = {
      name: 'wecom-sync-throw',
      appId: '',
      botIndex: -1,
      group: 'wecom',
      external: { command: 'bad\0command' },
    };
    const goodSpec = externalSpec('wecom-good-after-bad', stayScript(marker, 'good'), {}, { group: 'wecom' });
    const { sup, commandPath, statePath } = createSupervisor(root, {
      resolveGroup: () => ({ members: [badSpec, goodSpec], indeterminate: [] }),
      onMemberCommandResult: (res) => { results.push(res); },
    });

    sup.start([]);
    const afterStart = new Date(Date.now() + 10).toISOString();
    const badCmd: FleetCommand = {
      id: 'cmd-member-bad',
      op: 'start-member',
      name: badSpec.name,
      appId: '',
      botIndex: -1,
      at: afterStart,
    };
    const goodCmd: FleetCommand = {
      id: 'cmd-member-good',
      op: 'start-member',
      name: goodSpec.name,
      appId: '',
      botIndex: -1,
      at: afterStart,
    };
    enqueueFleetCommand(commandPath, badCmd);
    enqueueFleetCommand(commandPath, goodCmd);

    await sup.drainCommands(readFleetCommands(commandPath));

    expect(results).toEqual([
      expect.objectContaining({ id: badCmd.id, ok: false, reason: 'spawn_failed' }),
      expect.objectContaining({ id: goodCmd.id, ok: true, state: 'started' }),
    ]);
    expect(readFleetCommands(commandPath)).toEqual([]);
    expect(await waitFor(() => readLines(marker).includes('good'))).toBe(true);
    expect(readFleetState(statePath)?.procs.find((p) => p.name === goodSpec.name)?.status).toBe('online');
  });

  it('converges a legacy start-bot rename and reindex through the resolved old process name', async () => {
    const root = tmp();
    const marker = join(root, 'daemon-indices.log');
    const old = { name: 'botmux-0', appId: 'cli_rename', botIndex: 0 };
    const renamed = { name: 'botmux-1', appId: 'cli_rename', botIndex: 1 };
    const { sup, statePath, commandPath } = createSupervisor(root);
    writeFileSync(join(root, 'dist', 'index-daemon.js'), `
require('node:fs').appendFileSync(${JSON.stringify(marker)}, String(process.env.BOTMUX_BOT_INDEX) + '\\n');
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`);
    sup.start([old]);
    expect(await waitFor(() => readLines(marker).length === 1)).toBe(true);
    const oldPid = readFleetState(statePath)!.procs.find(p => p.name === old.name)!.pid;
    enqueueFleetCommand(commandPath, {
      id: 'start-bot-rename-reindex', op: 'start-bot', name: renamed.name,
      appId: renamed.appId, botIndex: renamed.botIndex, at: new Date().toISOString(),
      startCommandId: 'fresh-rename-reindex',
    });

    await sup.drainCommands(readFleetCommands(commandPath));

    expect(readFleetCommands(commandPath)).toEqual([]);
    expect(await waitFor(() => readLines(marker).length === 2)).toBe(true);
    expect(readLines(marker)).toEqual(['0', '1']);
    expect(await waitFor(() => !pidAlive(oldPid))).toBe(true);
    expect(readFleetState(statePath)!.procs.find(p => p.name === old.name)).toMatchObject({ status: 'stopped', pid: 0 });
    const current = readFleetState(statePath)!.procs.find(p => p.name === renamed.name)!;
    expect(current).toMatchObject({
      status: 'online', appId: renamed.appId, startCommandId: 'fresh-rename-reindex',
    });
    expect(current.pid).not.toBe(oldPid);
  });

  it('preserves supervisor_stopping for member ops during shutdown while leaving start-bot/stop-bot unacknowledged on disk', async () => {
    const root = tmp();
    const results: FleetCommandResult[] = [];
    const memberSpec = externalSpec('wecom-during-stop', 'setInterval(() => {}, 1000);', {}, { group: 'wecom' });
    const { sup, commandPath } = createSupervisor(root, {
      resolveGroup: () => ({ members: [memberSpec], indeterminate: [] }),
      onMemberCommandResult: (res) => { results.push(res); },
    });

    sup.start([]);
    await sup.stopAll();

    const at = new Date(Date.now() + 10).toISOString();
    const startBotCmd: FleetCommand = {
      id: 'cmd-start-bot-shutdown',
      op: 'start-bot',
      name: 'botmux-0',
      appId: 'cli_keep',
      botIndex: 0,
      at,
    };
    const startMemberCmd: FleetCommand = {
      id: 'cmd-start-member-shutdown',
      op: 'start-member',
      name: memberSpec.name,
      appId: '',
      botIndex: -1,
      at,
    };
    const stopBotCmd: FleetCommand = {
      id: 'cmd-stop-bot-shutdown',
      op: 'stop-bot',
      name: 'botmux-1',
      appId: 'cli_stop',
      botIndex: 1,
      at,
    };
    enqueueFleetCommand(commandPath, startBotCmd);
    enqueueFleetCommand(commandPath, startMemberCmd);
    enqueueFleetCommand(commandPath, stopBotCmd);

    await sup.drainCommands(readFleetCommands(commandPath));

    // Member command still produces supervisor_stopping and is acknowledged.
    expect(results).toEqual([
      expect.objectContaining({ id: startMemberCmd.id, ok: false, reason: 'supervisor_stopping' }),
    ]);
    // Non-member commands must NOT be falsely acknowledged/dropped during shutdown.
    expect(readFleetCommands(commandPath).map((c) => c.id)).toEqual([
      startBotCmd.id,
      stopBotCmd.id,
    ]);
  });
});
