import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetSupervisor, type FleetBotSpec } from '../src/core/fleet-supervisor.js';
import { readFleetState } from '../src/core/fleet-state-store.js';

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
});
