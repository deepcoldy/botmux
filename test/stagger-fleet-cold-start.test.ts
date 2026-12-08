import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { FleetSupervisor, type FleetBotSpec } from '../src/core/fleet-supervisor.js';
import { readFleetState } from '../src/core/fleet-state-store.js';
import {
  fleetStatePath, fleetCommandPath, stopBotViaSupervisor, resolveFleetBotByAppId,
} from '../src/core/fleet-runtime.js';
import { drainFleetCommands, readFleetCommands } from '../src/core/fleet-command-queue.js';

const dirs: string[] = [];
function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'fleet-stagger-')); dirs.push(d); return d; }
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (fn()) return true; await delay(20); }
  return fn();
}

/** A long-lived external member. External specs skip the bot-index env path and
 *  the feedback-maintenance admission, so the test drives only `start()`. */
function member(index: number): FleetBotSpec {
  return {
    name: `stagger-${index}`,
    appId: '',
    botIndex: index,
    external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
  };
}

function spawnedNames(sup: FleetSupervisor, statePath: string): string[] {
  return (readFleetState(statePath)?.procs ?? [])
    .filter(p => p.status === 'online' && p.pid > 1)
    .map(p => p.name);
}

const supervisors: FleetSupervisor[] = [];
function supervisor(statePath: string, root: string): FleetSupervisor {
  const sup = new FleetSupervisor({
    statePath, distDir: join(root, 'dist'), daemonEnv: {}, cwd: root, log: () => {},
  });
  supervisors.push(sup);
  return sup;
}

afterEach(async () => {
  for (const sup of supervisors.splice(0)) { try { await sup.stopAll(); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('fleet cold-start staggering', () => {
  it('spawns a small fleet synchronously so callers can read fleet-state immediately', () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const sup = supervisor(statePath, root);

    sup.start(Array.from({ length: 8 }, (_, i) => member(i)));

    expect(spawnedNames(sup, statePath)).toHaveLength(8);
  });

  it('spreads a large fleet boot over successive ticks and still starts every member', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const sup = supervisor(statePath, root);

    sup.start(Array.from({ length: 12 }, (_, i) => member(i)));

    // Only the first slot is synchronous; the rest are queued behind timers.
    expect(spawnedNames(sup, statePath)).toHaveLength(1);
    expect(await waitFor(() => spawnedNames(sup, statePath).length === 12, 5000)).toBe(true);
  });

  it('cancels queued cold starts on stopAll instead of spawning after the stop', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const sup = supervisor(statePath, root);

    sup.start(Array.from({ length: 12 }, (_, i) => member(i)));
    const atStop = spawnedNames(sup, statePath).length;
    expect(atStop).toBe(1);

    await sup.stopAll();
    // Longer than the whole stagger window; nothing may start after the stop.
    await delay(600);

    expect(spawnedNames(sup, statePath)).toHaveLength(0);
  });

  it('cancels a queued cold-start slot when that bot is stopped before it fires', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const sup = supervisor(statePath, root);
    const fleet = Array.from({ length: 12 }, (_, i) => member(i));

    sup.start(fleet);
    expect(spawnedNames(sup, statePath)).toEqual(['stagger-0']);

    // stagger-11 sits behind the whole queue; stopping it now must not let the
    // timer spawn it afterwards.
    await sup.stopOneBot('stagger-11');
    expect(await waitFor(() => spawnedNames(sup, statePath).length === 11, 5000)).toBe(true);
    await delay(400);

    expect(spawnedNames(sup, statePath)).toHaveLength(11);
    expect(spawnedNames(sup, statePath)).not.toContain('stagger-11');
  });

  it('invalidates every prior slot when a full start reconciles again', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const marker = join(root, 'restarted-slot.log');
    const target = 'stagger-restart-11';
    const fleet = Array.from({ length: 12 }, (_, i) => ({
      ...member(i),
      ...(i === 11 ? {
        name: target,
        external: {
          command: process.execPath,
          args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'spawn\\n'); setInterval(() => {}, 1000);`],
        },
      } : {}),
    }));
    const sup = supervisor(statePath, root);

    sup.start(fleet);
    await delay(60);
    // start() is explicitly idempotent. Its second reconciliation must replace
    // the old timer generation, not overwrite only the handles in the Map.
    sup.start(fleet);
    await sup.stopOneBot(target);
    expect(readFleetState(statePath)?.procs.find(p => p.name === target)?.status).toBe('stopped');

    await delay(700);
    const row = readFleetState(statePath)?.procs.find(p => p.name === target);
    expect(row?.status).toBe('stopped');
    expect(row?.pid ?? 0).toBe(0);
    expect(readMarkerLines(marker)).toBe(0);
  });

  it('publishes durable launching rows for queued slots immediately', () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const sup = supervisor(statePath, root);

    sup.start(Array.from({ length: 12 }, (_, i) => member(i)));

    const byName = new Map((readFleetState(statePath)?.procs ?? []).map((p) => [p.name, p]));
    expect(byName.get('stagger-0')?.status).toBe('online');
    for (let i = 1; i < 12; i++) {
      const row = byName.get(`stagger-${i}`);
      expect(row, `stagger-${i} should have a durable pending row`).toBeTruthy();
      expect(row?.status).toBe('launching');
      expect(row?.pid).toBe(0);
    }
  });

  it('routes the real stop-bot helper through the queue to cancel a queued slot', async () => {
    // The CLI helper classifies the bot from the fenced HOME's fleet-state and
    // enqueues a stop-bot command + SIGHUP; this test hosts the supervisor in
    // the same worker and drains that queue from a SIGHUP listener, mirroring
    // index-supervisor's drain loop.
    const configDir = dirname(fleetStatePath());
    mkdirSync(configDir, { recursive: true });
    const appId = 'cli_stagger_queue_probe';
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([{ name: 'stagger-probe-bot', larkAppId: appId }]));
    writeFileSync(fleetCommandPath(), JSON.stringify({ commands: [] }));
    const resolved = resolveFleetBotByAppId(appId)!;
    const targetName = resolved.name;
    const fleet: FleetBotSpec[] = Array.from({ length: 12 }, (_, i) =>
      i === 11
        ? {
            name: targetName, appId, botIndex: resolved.botIndex,
            external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
          }
        : member(i));

    const sup = supervisor(fleetStatePath(), configDir);
    let drainChain: Promise<void> = Promise.resolve();
    const onHup = () => {
      drainChain = drainChain.then(async () => {
        const commands = drainFleetCommands(fleetCommandPath());
        if (commands.length) await sup.drainCommands(commands);
      }).catch(() => { /* the assertion below reports the failure */ });
    };
    process.on('SIGHUP', onHup);
    try {
      sup.start(fleet);
      // The helper's own poll blocks this worker synchronously, so its return
      // state is not the assertion here; the production supervisor is a separate
      // process and drains the SIGHUP concurrently.
      stopBotViaSupervisor(appId, () => 'stagger-stop-cmd', () => new Date().toISOString(), 1200);

      const queued = readFleetCommands(fleetCommandPath());
      expect(queued.some((c) => c.op === 'stop-bot' && c.appId === appId)).toBe(true);

      const stopped = await waitFor(() => {
        const p = readFleetState(fleetStatePath())?.procs.find((x) => x.name === targetName);
        return p?.status === 'stopped';
      }, 5000);
      expect(stopped).toBe(true);
      await drainChain;
      await delay(500);

      const row = readFleetState(fleetStatePath())?.procs.find((x) => x.name === targetName);
      expect(row?.status).toBe('stopped');
      expect(row?.pid ?? 0).toBe(0);
    } finally {
      process.removeListener('SIGHUP', onHup);
    }
  });

  it('cancels the slot on an early explicit start and never resurrects a parked member', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const marker = join(root, 'spawns.log');
    const fast: FleetBotSpec = {
      name: 'stagger-fast-11', appId: '', botIndex: 0,
      external: {
        command: process.execPath,
        args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'spawn\\n'); setTimeout(() => process.exit(3), 60);`],
        restartPolicy: { noRestartExitCodes: [3], initialDelayMs: 10, maxDelayMs: 50, stableRunMs: 1000 },
      },
    };
    const fleet = Array.from({ length: 12 }, (_, i) => (i === 11 ? fast : member(i)));
    const sup = supervisor(statePath, root);

    sup.start(fleet);
    // Same call drainCommands('start-bot') makes for a queued member.
    sup.startOneBot(fleet[11]);

    await delay(900);
    const spawns = readMarkerLines(marker);
    expect(spawns).toBe(1);
    const row = readFleetState(statePath)?.procs.find((p) => p.name === 'stagger-fast-11');
    expect(row?.status).toBe('errored');
  });

  it('fires a slot with the spec refreshed by a group reconcile, not the boot snapshot', async () => {
    const root = tmp(); const statePath = join(root, 'fleet.json');
    const oldMarker = join(root, 'old.log');
    const newMarker = join(root, 'new.log');
    const oldSpec: FleetBotSpec = {
      name: 'stagger-refresh-11', appId: '', botIndex: 0, group: 'wecom',
      external: { command: process.execPath, args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(oldMarker)}, 'OLD\\n'); setInterval(() => {}, 1000);`] },
    };
    const newSpec: FleetBotSpec = {
      name: 'stagger-refresh-11', appId: '', botIndex: 0, group: 'wecom',
      external: { command: process.execPath, args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(newMarker)}, 'NEW\\n'); setInterval(() => {}, 1000);`] },
    };
    const fleet = Array.from({ length: 12 }, (_, i) => (i === 11 ? oldSpec : member(i)));
    const sup = new FleetSupervisor({
      statePath, distDir: join(root, 'dist'), daemonEnv: {}, cwd: root, log: () => {},
      resolveGroup: () => ({ members: [newSpec], indeterminate: [], notes: [] }),
    });
    supervisors.push(sup);

    sup.start(fleet);
    await delay(60); // before the index-11 slot at 11 * 25ms = 275ms
    const rec = await sup.reconcileGroup('wecom');
    expect(rec.updated).toContain('stagger-refresh-11');

    await delay(700);
    expect(readMarkerLines(newMarker)).toBe(1);
    expect(readMarkerLines(oldMarker)).toBe(0);
  });
});

function readMarkerLines(path: string): number {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}
