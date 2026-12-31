import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { FleetSupervisor, pidAlive, type FleetBotSpec } from '../src/core/fleet-supervisor.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { readFleetState, writeFleetState } from '../src/core/fleet-state-store.js';
import { fleetProcessIdentityRuntime, readFleetProcessCommandLine } from '../src/core/fleet-process-identity.js';
import {
  fleetStatePath, fleetCommandPath, stopBotViaSupervisor, resolveFleetBotByAppId,
} from '../src/core/fleet-runtime.js';
import { drainFleetCommands, readFleetCommands } from '../src/core/fleet-command-queue.js';

// Linux wraps before pid_max (at most 2^22), and macOS stops at 99,999.
// A live, unrelated process can fail the command check before pidExists
// gets to exercise the claim window (#6831). Keep both dead rows distinct.
const deadPid = 4_194_304;
const gatePid = deadPid + 1;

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

  it('closes the claim-to-publish stop-bot short-circuit window on staggered cold start (#4865)', async () => {
    const configDir = dirname(fleetStatePath());
    mkdirSync(configDir, { recursive: true });
    const appId = 'cli_claim_window_stagger';
    const marker = join(configDir, 'claim-window-stagger.log');
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([{ name: 'claim-window-bot', larkAppId: appId }]));
    writeFileSync(fleetCommandPath(), JSON.stringify({ commands: [] }));
    const resolved = resolveFleetBotByAppId(appId)!;
    const targetName = resolved.name;
    const nowIso = new Date().toISOString();
    // Seed a legacy stopped row for the target + a dead online row for another
    // member so start()'s reconciliation invokes pidExists() strictly AFTER
    // claimFleetOwnership() wrote supervisorPid and BEFORE publishStaggerPending().
    writeFleetState(fleetStatePath(), {
      supervisorPid: 0,
      supervisorStartedAt: nowIso,
      procs: [
        { name: targetName, appId, pid: 0, status: 'stopped', restarts: 0, startedAt: nowIso },
        { name: 'stagger-0', appId: '', pid: deadPid, status: 'online', restarts: 0, startedAt: nowIso },
      ],
    });
    const fleet: FleetBotSpec[] = Array.from({ length: 12 }, (_, i) =>
      i === 11
        ? {
            name: targetName, appId, botIndex: resolved.botIndex,
            external: {
              command: process.execPath,
              args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'spawn\\n'); setInterval(() => {}, 1000);`],
            },
          }
        : member(i));

    let probed = false;
    let probeResult: ReturnType<typeof stopBotViaSupervisor> | undefined;
    const sup = new FleetSupervisor({
      statePath: fleetStatePath(),
      distDir: join(configDir, 'dist'),
      daemonEnv: {},
      cwd: configDir,
      log: () => {},
      processIdentityRuntime: {
        ...fleetProcessIdentityRuntime,
        pidExists: (pid) => {
          if (!probed && pid === deadPid) {
            probed = true;
            // Mid-start probe: ownership claim is already on disk, reconcile is still running.
            probeResult = stopBotViaSupervisor(appId, () => 'claim-window-stop', () => new Date().toISOString(), 0);
          }
          return fleetProcessIdentityRuntime.pidExists(pid);
        },
      },
    });
    supervisors.push(sup);

    let drainChain: Promise<void> = Promise.resolve();
    const onHup = () => {
      drainChain = drainChain.then(async () => {
        const commands = drainFleetCommands(fleetCommandPath());
        if (commands.length) await sup.drainCommands(commands);
      }).catch(() => {});
    };
    process.on('SIGHUP', onHup);
    try {
      sup.start(fleet);
      expect(probed).toBe(true);
      // Must NOT short-circuit as already-stopped; with timeoutMs=0 in-process it
      // enqueues stop-bot + sends SIGHUP and returns timeout until SIGHUP drains.
      expect(probeResult).toMatchObject({ ok: false, reason: 'timeout', name: targetName });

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
      expect(readMarkerLines(marker)).toBe(0);
    } finally {
      process.removeListener('SIGHUP', onHup);
    }
  });

  it('closes the claim-to-spawn stop-bot window on small sync fleets and dead online rows (#4865)', async () => {
    const configDir = dirname(fleetStatePath());
    mkdirSync(configDir, { recursive: true });
    const appIdAbsent = 'cli_claim_window_absent';
    const appIdDeadOnline = 'cli_claim_window_dead_online';
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([
      { name: 'sync-absent-bot', larkAppId: appIdAbsent },
      { name: 'sync-dead-online-bot', larkAppId: appIdDeadOnline },
    ]));
    writeFileSync(fleetCommandPath(), JSON.stringify({ commands: [] }));
    const resAbsent = resolveFleetBotByAppId(appIdAbsent)!;
    const resDeadOnline = resolveFleetBotByAppId(appIdDeadOnline)!;
    const nowIso = new Date().toISOString();
    // Seed only the dead online row; sync-absent-bot has NO row at all yet.
    writeFleetState(fleetStatePath(), {
      supervisorPid: 0,
      supervisorStartedAt: nowIso,
      procs: [
        { name: resDeadOnline.name, appId: appIdDeadOnline, pid: deadPid, status: 'online', restarts: 0, startedAt: nowIso },
      ],
    });
    const fleet: FleetBotSpec[] = [
      {
        name: resAbsent.name, appId: appIdAbsent, botIndex: resAbsent.botIndex,
        external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      },
      {
        name: resDeadOnline.name, appId: appIdDeadOnline, botIndex: resDeadOnline.botIndex,
        external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      },
    ];

    let absentProbe: ReturnType<typeof stopBotViaSupervisor> | undefined;
    const sup = new FleetSupervisor({
      statePath: fleetStatePath(),
      distDir: join(configDir, 'dist'),
      daemonEnv: {},
      cwd: configDir,
      log: () => {},
      processIdentityRuntime: {
        ...fleetProcessIdentityRuntime,
        pidExists: (pid) => {
          if (!absentProbe && pid === deadPid) {
            absentProbe = stopBotViaSupervisor(appIdAbsent, () => 'sync-absent-stop', () => new Date().toISOString(), 0);
          }
          return fleetProcessIdentityRuntime.pidExists(pid);
        },
      },
    });
    supervisors.push(sup);

    let drainChain: Promise<void> = Promise.resolve();
    const onHup = () => {
      drainChain = drainChain.then(async () => {
        const commands = drainFleetCommands(fleetCommandPath());
        if (commands.length) await sup.drainCommands(commands);
      }).catch(() => {});
    };
    process.on('SIGHUP', onHup);
    try {
      sup.start(fleet);
      expect(absentProbe).toMatchObject({ ok: false, reason: 'timeout', name: resAbsent.name });
      const stopped = await waitFor(() => {
        const p = readFleetState(fleetStatePath())?.procs.find((x) => x.name === resAbsent.name);
        return p?.status === 'stopped';
      }, 5000);
      expect(stopped).toBe(true);
      await drainChain;
      const deadOnlineRow = readFleetState(fleetStatePath())?.procs.find((x) => x.name === resDeadOnline.name);
      expect(deadOnlineRow?.status).toBe('online');
    } finally {
      process.removeListener('SIGHUP', onHup);
    }
  });

  it('does not let orphan-retirement terminal write flash a configured dead row to stopped before respawn (#4865)', async () => {
    const configDir = dirname(fleetStatePath());
    mkdirSync(configDir, { recursive: true });
    const appIdT = 'cli_claim_window_retire_t';
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([
      { name: 'retire-target-bot', larkAppId: appIdT },
    ]));
    writeFileSync(fleetCommandPath(), JSON.stringify({ commands: [] }));
    const resolvedT = resolveFleetBotByAppId(appIdT)!;
    const targetName = resolvedT.name;
    const gateName = 'retire-gate';
    const nowIso = new Date().toISOString();
    // Order matters: T first. A dead orphan retires synchronously inside the
    // start() orphan scan (stale pid skips the SIGTERM await), so by the time G's
    // pidExists hook runs, T's terminal write has already landed.
    writeFleetState(fleetStatePath(), {
      supervisorPid: 0,
      supervisorStartedAt: nowIso,
      procs: [
        { name: targetName, appId: appIdT, pid: deadPid, generation: 1, status: 'online', restarts: 0, startedAt: nowIso },
        { name: gateName, appId: '', pid: gatePid, generation: 1, status: 'online', restarts: 0, startedAt: nowIso },
      ],
    });
    const fleet: FleetBotSpec[] = [
      {
        name: targetName, appId: appIdT, botIndex: resolvedT.botIndex,
        external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      },
      {
        name: gateName, appId: '', botIndex: 1,
        external: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      },
    ];

    let probed = false;
    let probeResult: ReturnType<typeof stopBotViaSupervisor> | undefined;
    const sup = new FleetSupervisor({
      statePath: fleetStatePath(),
      distDir: join(configDir, 'dist'),
      daemonEnv: {},
      cwd: configDir,
      log: () => {},
      processIdentityRuntime: {
        ...fleetProcessIdentityRuntime,
        pidExists: (pid) => {
          if (!probed && pid === gatePid) {
            probed = true;
            // T's retire terminal write is already on disk. It must still read
            // 'launching' (respawn pending), not a false 'stopped'.
            probeResult = stopBotViaSupervisor(appIdT, () => 'retire-window-stop', () => new Date().toISOString(), 0);
          }
          return fleetProcessIdentityRuntime.pidExists(pid);
        },
      },
    });
    supervisors.push(sup);

    let drainChain: Promise<void> = Promise.resolve();
    const onHup = () => {
      drainChain = drainChain.then(async () => {
        const commands = drainFleetCommands(fleetCommandPath());
        if (commands.length) await sup.drainCommands(commands);
      }).catch(() => {});
    };
    process.on('SIGHUP', onHup);
    try {
      sup.start(fleet);
      expect(probed).toBe(true);
      expect(probeResult).toMatchObject({ ok: false, reason: 'timeout', name: targetName });

      const stopped = await waitFor(() => {
        const p = readFleetState(fleetStatePath())?.procs.find((x) => x.name === targetName);
        return p?.status === 'stopped';
      }, 5000);
      expect(stopped).toBe(true);
      await drainChain;
      const row = readFleetState(fleetStatePath())?.procs.find((x) => x.name === targetName);
      expect(row?.status).toBe('stopped');
      expect(row?.pid ?? 0).toBe(0);
    } finally {
      process.removeListener('SIGHUP', onHup);
    }
  });

  it.each(['stopped', 'errored'] as const)(
    'keeps a live pid on a legacy %s row so orphan reclaim replaces it instead of double-spawning (#4996 R1)',
    async (legacyStatus) => {
      const configDir = dirname(fleetStatePath());
      mkdirSync(configDir, { recursive: true });
      const appId = `cli_claim_livepid_${legacyStatus}`;
      const holdScript = join(configDir, `hold-${legacyStatus}.cjs`);
      writeFileSync(holdScript, 'setInterval(() => {}, 1000);\n');
      writeFileSync(join(configDir, 'bots.json'), JSON.stringify([
        { name: `livepid-${legacyStatus}`, larkAppId: appId },
      ]));
      writeFileSync(fleetCommandPath(), JSON.stringify({ commands: [] }));
      const resolved = resolveFleetBotByAppId(appId)!;
      const targetName = resolved.name;

      // A legacy/partial row whose recorded pid is STILL a live process.
      const original = spawnTsScript(holdScript, [], { stdio: 'ignore' });
      const originalPid = original.pid!;
      try {
        // bun 的 spawn 在子进程 exec 完成前就返回，此时 /proc/<pid>/cmdline 为空。旧行没有
        // processStart，只能靠命令行认人；读到空值会被当成 pid 复用，不发 SIGTERM（#5084）。
        expect(await waitFor(
          () => readFleetProcessCommandLine(originalPid)?.includes(holdScript) === true, 3000,
        )).toBe(true);
        const nowIso = new Date().toISOString();
        writeFleetState(fleetStatePath(), {
          supervisorPid: 0,
          supervisorStartedAt: nowIso,
          procs: [{
            name: targetName, appId, pid: originalPid, generation: 1,
            status: legacyStatus, restarts: 0, startedAt: nowIso,
          }],
        });
        const spec: FleetBotSpec = {
          name: targetName, appId, botIndex: resolved.botIndex,
          external: { command: process.execPath, args: [holdScript] },
        };
        const sup = new FleetSupervisor({
          statePath: fleetStatePath(),
          distDir: join(configDir, 'dist'),
          daemonEnv: {},
          cwd: configDir,
          log: () => {},
        });
        supervisors.push(sup);

        sup.start([spec]);

        // The recorded live process must be reclaimed (SIGTERM), not left
        // running next to a freshly spawned replacement.
        const reclaimed = await waitFor(() => !pidAlive(originalPid), 6000);
        expect(reclaimed).toBe(true);
        const replaced = await waitFor(() => {
          const p = readFleetState(fleetStatePath())?.procs.find((x) => x.name === targetName);
          return p?.status === 'online' && (p.pid ?? 0) > 1 && p.pid !== originalPid;
        }, 6000);
        expect(replaced).toBe(true);
      } finally {
        try { if (pidAlive(originalPid)) process.kill(originalPid, 'SIGKILL'); } catch { /* already gone */ }
        original.kill('SIGKILL');
      }
    },
    20000,
  );
});

function readMarkerLines(path: string): number {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}
