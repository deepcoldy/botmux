import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { loadPluginServiceDefinition } from '../src/core/plugins/runtime.js';
import {
  MAX_PLUGIN_KILL_TIMEOUT_MS,
  MAX_PLUGIN_WATCH_DELAY_MS,
  deletePluginServices,
  resolvePluginServiceSpec,
  serviceUrls,
  startPluginServices,
  stopPluginServices,
  withPluginServiceLock,
} from '../src/core/plugins/service-manager.js';
import {
  changePluginService,
  readPluginProcesses,
} from '../src/core/plugins/supervisor-client.js';
import {
  DEFAULT_PLUGIN_KILL_TIMEOUT_MS,
  clampPluginKillTimeoutMs,
  normalizePluginServiceSpec,
  pluginServiceName,
  pluginSupervisorDesiredPath,
  pluginSupervisorDir,
  pluginSupervisorResultPath,
  pluginSupervisorStatePath,
  pluginSupervisorSwapJournalPath,
  readPluginSupervisorDesired,
  readPluginSupervisorResult,
  readPluginSupervisorState,
} from '../src/core/plugins/supervisor-store.js';
import {
  PLUGIN_CARD_ACTION_ENDPOINT_ENV,
} from '../src/core/plugins/card-actions/protocol.js';
import { PLUGIN_COMMANDS_ENDPOINT_ENV } from '../src/core/plugins/commands/protocol.js';
import { NATIVE_GATEWAY_CORE_LAUNCH_ENV } from '../src/core/native-gateway-contract.js';
import { readFleetState } from '../src/core/fleet-state-store.js';
import {
  inspectFleetProcess,
  inspectSupervisorState,
  signalAttestedFleetProcess,
} from '../src/core/fleet-process-identity.js';
import { pidAlive } from '../src/core/fleet-supervisor.js';
import { userSystemdBusEnv } from '../src/core/session-scope.js';
import { isLinuxZombie, readFleetDurableProcessIdentity } from '../src/utils/process-identity.js';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until(check: () => boolean, label: string, timeout = 30_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`timed out: ${label}`);
    await delay(40);
  }
}

describe('plugin supervisor lifecycle & hardening', () => {
  let home: string;

  beforeEach(() => {
    const tempParent = process.platform === 'win32' ? tmpdir() : '/tmp';
    home = mkdtempSync(join(tempParent, 'plugin-hardening-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTMUX_NO_CLAIM', '1');
    vi.stubEnv('BOTMUX_FENCED_RUN', '1');
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', undefined);
    expect(userSystemdBusEnv()).toBeUndefined();
  });

  afterEach(async () => {
    const statePath = pluginSupervisorStatePath();
    const state = readFleetState(statePath);
    if (state && state.supervisorPid > 1 && state.supervisorPid !== process.pid
      && inspectSupervisorState(state).status === 'exact') {
      try { process.kill(state.supervisorPid, 'SIGTERM'); } catch { /* already gone */ }
      await until(() => !pidAlive(state.supervisorPid) || isLinuxZombie(state.supervisorPid), 'supervisor shutdown', 15_000);
    }
    for (const p of state?.procs ?? []) {
      if (p.pid <= 1 || p.pid === process.pid) continue;
      const inspection = inspectFleetProcess(
        p.pid, p.processStart, undefined, () => false, undefined, false,
      );
      if (inspection.status === 'exact') {
        signalAttestedFleetProcess(inspection.attestation, 'SIGKILL');
      }
    }
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function installFixture(
    id: string,
    options: {
      linked?: boolean;
      port?: number;
      killTimeoutMs?: number;
      watchDelayMs?: number;
      extraEnv?: Record<string, string>;
      nativeGateway?: boolean;
      cardActionsEndpoint?: string;
      commandsEndpoint?: string;
      body?: string;
    } = {},
  ) {
    const root = join(home, `src-${id}`);
    mkdirSync(join(root, 'dist', 'service'), { recursive: true });
    mkdirSync(join(root, 'dist', 'botmux-build'), { recursive: true });
    writeFileSync(join(root, 'dist', 'package.json'), '{"type":"commonjs"}');
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: `@botmux-ai/plugin-${id}`,
      version: '1.0.0',
      keywords: ['botmux-plugin'],
      botmux: {
        schemaVersion: 1,
        id,
        service: {
          mode: 'manual',
          ...(options.nativeGateway ? { nativeGateway: 1 } : {}),
        },
      },
    }));
    if (options.cardActionsEndpoint) {
      mkdirSync(join(root, 'dist', 'card-actions'), { recursive: true });
      writeFileSync(join(root, 'dist', 'card-actions', 'index.json'), JSON.stringify({
        schemaVersion: 1,
        actions: [`${id}.action`],
        endpoint: options.cardActionsEndpoint,
      }));
    }
    if (options.commandsEndpoint) {
      mkdirSync(join(root, 'dist', 'commands'), { recursive: true });
      writeFileSync(join(root, 'dist', 'commands', 'index.json'), JSON.stringify({
        schemaVersion: 1,
        endpoint: options.commandsEndpoint,
        commands: [{ name: `/${id}` }],
      }));
    }
    const markerPath = join(home, `${id}.ready`);
    const spawnsLogPath = join(home, `${id}.spawns`);
    const stoppingFlagPath = join(home, `${id}.stopping`);
    writeFileSync(join(root, 'dist', 'service', 'index.js'), `module.exports = {
      mode: 'manual',
      ${options.port !== undefined ? `port: ${options.port},` : ''}
      pm2: {
        script: './service/server.cjs',
        env: {
          ...${JSON.stringify(options.extraEnv ?? {})},
          MARKER: ${JSON.stringify(markerPath)},
          SPAWNS_LOG: ${JSON.stringify(spawnsLogPath)},
          STOPPING_FLAG: ${JSON.stringify(stoppingFlagPath)},
        },
        autorestart: true,
        ${options.killTimeoutMs !== undefined ? `killTimeoutMs: ${options.killTimeoutMs},` : 'killTimeoutMs: 250,'}
        ${options.watchDelayMs !== undefined ? `watchDelayMs: ${options.watchDelayMs},` : 'watchDelayMs: 80,'}
      },
    };\n`);
    writeFileSync(join(root, 'dist', 'service', 'server.cjs'), options.body ?? `
      const fs = require('node:fs');
      process.on('SIGTERM', () => process.exit(0));
      fs.appendFileSync(process.env.SPAWNS_LOG, String(process.pid) + '\\n');
      const tmp = process.env.MARKER + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid }));
      fs.renameSync(tmp, process.env.MARKER);
      setInterval(() => {}, 1000);
    `);
    const installed = installLocalPlugin(root, { link: options.linked });
    return { ...installed, root, markerPath, spawnsLogPath, stoppingFlagPath };
  }

  const readReadyPid = (markerPath: string): number | undefined => {
    if (!existsSync(markerPath)) return undefined;
    try { return JSON.parse(readFileSync(markerPath, 'utf8')).pid as number; }
    catch { return undefined; }
  };

  const readSpawnPids = (spawnsLogPath: string): number[] => {
    if (!existsSync(spawnsLogPath)) return [];
    return readFileSync(spawnsLogPath, 'utf8')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(Number);
  };

  const proc = (id: string) => readPluginProcesses().find(p => p.name === pluginServiceName(id));

  it('removes unapplied residual plugin rows from state.json during supervisor reconcile without failing delete', async () => {
    const keeper = installFixture('keeper');
    installFixture('ghost');

    const started = await startPluginServices(['keeper']);
    expect(started[0].action).toBe('started');
    await until(() => {
      const pid = readReadyPid(keeper.markerPath);
      return pid !== undefined && pid === proc('keeper')?.pid;
    }, 'keeper ready');
    const keeperPid = proc('keeper')!.pid!;

    // Inject a residual stopped plugin row that is NOT tracked in the live
    // supervisor's in-memory `applied` map (the same state seen after a
    // cold-start/recovery when `applied` is empty for removed services).
    const stateBefore = readPluginSupervisorState()!;
    stateBefore.procs.push({
      name: pluginServiceName('ghost'),
      appId: '',
      pid: 0,
      generation: 1,
      status: 'stopped',
      restarts: 0,
      lastExitCode: 0,
      startedAt: new Date().toISOString(),
    });
    writeFileSync(pluginSupervisorStatePath(), JSON.stringify(stateBefore, null, 2));
    expect(proc('ghost')?.status).toBe('stopped');

    const reports = await deletePluginServices(['ghost']);
    expect(reports).toEqual([expect.objectContaining({ pluginId: 'ghost', action: 'deleted' })]);
    expect(proc('ghost')).toBeUndefined();
    expect(readPluginSupervisorState()!.procs.some(p => p.name === pluginServiceName('ghost'))).toBe(false);
    expect(proc('keeper')?.pid).toBe(keeperPid);
  }, 30_000);

  it('cancels linked watch auto-restart when stop arrives while stopOneBot is in flight', async () => {
    const slowStopBody = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {
        fs.writeFileSync(process.env.STOPPING_FLAG, String(process.pid));
        setTimeout(() => process.exit(0), 600);
      });
      fs.appendFileSync(process.env.SPAWNS_LOG, String(process.pid) + '\\n');
      const tmp = process.env.MARKER + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid }));
      fs.renameSync(tmp, process.env.MARKER);
      setInterval(() => {}, 1000);
    `;
    const svc = installFixture('watch-stop-race', {
      linked: true,
      killTimeoutMs: 5_000,
      watchDelayMs: 50,
      body: slowStopBody,
    });

    await startPluginServices(['watch-stop-race']);
    await until(() => readReadyPid(svc.markerPath) !== undefined && readReadyPid(svc.markerPath) === proc('watch-stop-race')?.pid, 'watch-stop-race ready');
    expect(readSpawnPids(svc.spawnsLogPath)).toHaveLength(1);

    // Trigger watch rebuild; wait until supervisor enters stopOneBot and sends SIGTERM.
    writeFileSync(join(svc.root, 'dist', 'botmux-build', 'stamp'), 'rebuild-1');
    await until(() => existsSync(svc.stoppingFlagPath), 'watch stopOneBot in flight');

    // Issue stop while stopOneBot is still awaiting child exit.
    const stopReports = await stopPluginServices(['watch-stop-race']);
    expect(stopReports[0].action).toBe('stopped');
    await delay(400);

    expect(readSpawnPids(svc.spawnsLogPath)).toHaveLength(1);
    expect(proc('watch-stop-race')?.status).toBe('stopped');
    expect(readPluginSupervisorDesired().services['watch-stop-race'].running).toBe(false);
  }, 30_000);

  it('cancels linked watch auto-restart when supervisor receives SIGTERM during stopOneBot', async () => {
    const slowStopBody = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {
        fs.writeFileSync(process.env.STOPPING_FLAG, String(process.pid));
        setTimeout(() => process.exit(0), 600);
      });
      fs.appendFileSync(process.env.SPAWNS_LOG, String(process.pid) + '\\n');
      const tmp = process.env.MARKER + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid }));
      fs.renameSync(tmp, process.env.MARKER);
      setInterval(() => {}, 1000);
    `;
    const svc = installFixture('watch-shutdown-race', {
      linked: true,
      killTimeoutMs: 5_000,
      watchDelayMs: 50,
      body: slowStopBody,
    });

    await startPluginServices(['watch-shutdown-race']);
    await until(() => readReadyPid(svc.markerPath) !== undefined && readReadyPid(svc.markerPath) === proc('watch-shutdown-race')?.pid, 'watch-shutdown-race ready');
    const supervisorPid = readPluginSupervisorState()!.supervisorPid;
    expect(readSpawnPids(svc.spawnsLogPath)).toHaveLength(1);

    writeFileSync(join(svc.root, 'dist', 'botmux-build', 'stamp'), 'rebuild-2');
    await until(() => existsSync(svc.stoppingFlagPath), 'watch shutdown stopOneBot in flight');

    process.kill(supervisorPid, 'SIGTERM');
    await until(() => !pidAlive(supervisorPid) || isLinuxZombie(supervisorPid), 'supervisor exit');
    await delay(300);

    expect(readSpawnPids(svc.spawnsLogPath)).toHaveLength(1);
  }, 30_000);

  it('does not launch a detached supervisor when removing or stopping an already-stopped offline plugin', async () => {
    const rem = installFixture('offline-rem');
    const stopSvc = installFixture('offline-stop');
    const remSpec = resolvePluginServiceSpec(rem.record, (await loadPluginServiceDefinition(rem.record))!);
    const stopSpec = resolvePluginServiceSpec(stopSvc.record, (await loadPluginServiceDefinition(stopSvc.record))!);

    mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
    writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify({
      revision: 'rev-1',
      target: '',
      services: {
        'offline-rem': { spec: remSpec, running: false },
        'offline-stop': { spec: stopSpec, running: false },
      },
    }));
    writeFileSync(pluginSupervisorStatePath(), JSON.stringify({
      supervisorPid: 0,
      supervisorStartedAt: new Date().toISOString(),
      procs: [
        { name: pluginServiceName('offline-rem'), appId: '', pid: 0, generation: 1, status: 'errored', restarts: 1, lastExitCode: 1, startedAt: null },
        { name: pluginServiceName('offline-stop'), appId: '', pid: 0, generation: 1, status: 'stopped', restarts: 0, lastExitCode: 0, startedAt: null },
      ],
    }));
    writeFileSync(pluginSupervisorResultPath(), JSON.stringify({
      revision: 'rev-1',
      pid: 2_147_483_647,
      processStart: 'dead-host',
    }));

    // 1. Offline stop must not cold-start a supervisor.
    const stopReports = await stopPluginServices(['offline-stop']);
    expect(stopReports).toEqual([expect.objectContaining({
      pluginId: 'offline-stop',
      action: 'not-running',
      status: 'stopped',
    })]);
    expect(existsSync(join(pluginSupervisorDir(), 'supervisor.log'))).toBe(false);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
    expect(readPluginSupervisorState()!.supervisorPid).toBe(0);
    expect(readPluginSupervisorResult()!.pid).toBe(2_147_483_647);

    // 2. Offline remove atomically cleans the stopped/errored row without launching supervisor.
    const deleteReports = await deletePluginServices(['offline-rem']);
    expect(deleteReports).toEqual([expect.objectContaining({
      pluginId: 'offline-rem',
      action: 'deleted',
    })]);
    expect(existsSync(join(pluginSupervisorDir(), 'supervisor.log'))).toBe(false);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
    expect(readPluginSupervisorState()!.supervisorPid).toBe(0);
    expect(readPluginSupervisorState()!.procs.map(p => p.name)).toEqual([pluginServiceName('offline-stop')]);
    expect(readPluginSupervisorDesired().services['offline-rem']).toBeUndefined();
    expect(readPluginSupervisorDesired().target).toBe('');
    expect(proc('offline-rem')).toBeUndefined();
  });

  it('still launches supervisor to reap a real live orphan process on stop when no supervisor is active', async () => {
    const orphan = installFixture('live-orphan');
    const spec = resolvePluginServiceSpec(orphan.record, (await loadPluginServiceDefinition(orphan.record))!);
    const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'], {
      stdio: 'ignore',
    });
    await once(child, 'spawn');
    try {
      const birth = readFleetDurableProcessIdentity(child.pid!);
      expect(birth).toBeTruthy();
      mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
      writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify({
        revision: 'rev-orphan',
        target: 'live-orphan',
        services: { 'live-orphan': { spec, running: true } },
      }));
      writeFileSync(pluginSupervisorStatePath(), JSON.stringify({
        supervisorPid: 0,
        supervisorStartedAt: new Date().toISOString(),
        procs: [{
          name: pluginServiceName('live-orphan'),
          appId: '',
          pid: child.pid!,
          processStart: birth,
          generation: 1,
          status: 'online',
          restarts: 0,
          lastExitCode: null,
          startedAt: new Date().toISOString(),
        }],
      }));

      await changePluginService('live-orphan', 'stop');
      expect(pidAlive(child.pid!) && !isLinuxZombie(child.pid!)).toBe(false);
      expect(readPluginSupervisorDesired().services['live-orphan'].running).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* */ }
      }
    }
  }, 30_000);

  it('clamps killTimeoutMs and watchDelayMs to finite bounded integers and rejects malformed desired.json timeouts', async () => {
    expect(MAX_PLUGIN_KILL_TIMEOUT_MS).toBe(60_000);
    expect(MAX_PLUGIN_WATCH_DELAY_MS).toBe(60_000);

    const svc = installFixture('bounds-check', { linked: true });
    const base = (await loadPluginServiceDefinition(svc.record))!;

    const clampedHigh = resolvePluginServiceSpec(svc.record, {
      ...base,
      pm2: { ...base.pm2, killTimeoutMs: 2_147_483_648, watchDelayMs: 999_999_999 },
    });
    const atMax = resolvePluginServiceSpec(svc.record, {
      ...base,
      pm2: { ...base.pm2, killTimeoutMs: MAX_PLUGIN_KILL_TIMEOUT_MS, watchDelayMs: MAX_PLUGIN_WATCH_DELAY_MS },
    });
    expect(clampedHigh.external.killTimeoutMs).toBe(MAX_PLUGIN_KILL_TIMEOUT_MS);
    expect(clampedHigh.watch?.delayMs).toBe(MAX_PLUGIN_WATCH_DELAY_MS);
    expect(clampedHigh.external.configHash).toBe(atMax.external.configHash);

    const fractionalAndNegative = resolvePluginServiceSpec(svc.record, {
      ...base,
      pm2: { ...base.pm2, killTimeoutMs: -50, watchDelayMs: 1234.9 },
    });
    expect(fractionalAndNegative.external.killTimeoutMs).toBe(0);
    expect(fractionalAndNegative.watch?.delayMs).toBe(1234);

    const nonFinite = resolvePluginServiceSpec(svc.record, {
      ...base,
      pm2: { ...base.pm2, killTimeoutMs: Number.NaN, watchDelayMs: Number.POSITIVE_INFINITY },
    });
    expect(nonFinite.external.killTimeoutMs).toBeUndefined();
    expect(nonFinite.watch?.delayMs).toBe(2_000);

    // Direct clamp helper defends against NaN/Infinity/negative/overflow.
    expect(clampPluginKillTimeoutMs(Number.NaN)).toBe(DEFAULT_PLUGIN_KILL_TIMEOUT_MS);
    expect(clampPluginKillTimeoutMs(Number.POSITIVE_INFINITY)).toBe(DEFAULT_PLUGIN_KILL_TIMEOUT_MS);
    expect(clampPluginKillTimeoutMs(-100)).toBe(0);
    expect(clampPluginKillTimeoutMs(1500.9)).toBe(1500);
    expect(clampPluginKillTimeoutMs(2_147_483_648)).toBe(MAX_PLUGIN_KILL_TIMEOUT_MS);

    // normalizePluginServiceSpec strips NaN and clamps overflow before persistence.
    const normalized = normalizePluginServiceSpec({
      ...atMax,
      external: { ...atMax.external, killTimeoutMs: Number.NaN },
      watch: { path: '/tmp/x', delayMs: 999_999 },
    });
    expect(normalized.external.killTimeoutMs).toBeUndefined();
    expect(normalized.watch?.delayMs).toBe(MAX_PLUGIN_WATCH_DELAY_MS);

    // readPluginSupervisorDesired fails closed on invalid killTimeoutMs or watch.delayMs.
    mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
    for (const badKill of [-1, 1.5, '5000', null]) {
      writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify({
        revision: 'r1',
        target: 'bounds-check',
        services: {
          'bounds-check': {
            running: true,
            spec: {
              name: pluginServiceName('bounds-check'),
              external: { command: process.execPath, killTimeoutMs: badKill },
            },
          },
        },
      }));
      expect(() => readPluginSupervisorDesired()).toThrow('plugin_supervisor_invalid_spec:bounds-check');
    }

    writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify({
      revision: 'r1',
      target: 'bounds-check',
      services: {
        'bounds-check': {
          running: true,
          spec: {
            name: pluginServiceName('bounds-check'),
            external: { command: process.execPath, killTimeoutMs: 500 },
            watch: { path: '/tmp/watch', delayMs: -5 },
          },
        },
      },
    }));
    expect(() => readPluginSupervisorDesired()).toThrow('plugin_supervisor_invalid_spec:bounds-check');
  });

  it('unconditionally strips forged host-reserved endpoint env vars on non-contributing plugins', async () => {
    const plain = installFixture('plain-scrub', {
      extraEnv: {
        [PLUGIN_CARD_ACTION_ENDPOINT_ENV]: '/forged-card',
        [PLUGIN_COMMANDS_ENDPOINT_ENV]: '/forged-cmd',
        SAFE_CUSTOM_KEY: 'keep-me',
      },
    });
    const plainDef = (await loadPluginServiceDefinition(plain.record))!;
    let observedPublicEnv: Record<string, string> = {};
    plainDef.urls = ({ env }) => {
      observedPublicEnv = { ...env };
      return {};
    };
    serviceUrls(plain.record, plainDef);
    expect(observedPublicEnv[PLUGIN_CARD_ACTION_ENDPOINT_ENV]).toBeUndefined();
    expect(observedPublicEnv[PLUGIN_COMMANDS_ENDPOINT_ENV]).toBeUndefined();
    expect(observedPublicEnv.SAFE_CUSTOM_KEY).toBe('keep-me');

    const plainSpec = resolvePluginServiceSpec(plain.record, plainDef);
    expect(plainSpec.external.env[PLUGIN_CARD_ACTION_ENDPOINT_ENV]).toBeUndefined();
    expect(plainSpec.external.env[PLUGIN_COMMANDS_ENDPOINT_ENV]).toBeUndefined();
    expect(plainSpec.external.env.SAFE_CUSTOM_KEY).toBe('keep-me');

    // Positive control: opted-in capabilities still receive host-verified values.
    const privileged = installFixture('privileged-inject', {
      port: 44321,
      nativeGateway: true,
      cardActionsEndpoint: '/verified/card',
      commandsEndpoint: '/verified/cmd',
      extraEnv: {
        [PLUGIN_CARD_ACTION_ENDPOINT_ENV]: '/forged-card',
        [PLUGIN_COMMANDS_ENDPOINT_ENV]: '/forged-cmd',
        [NATIVE_GATEWAY_CORE_LAUNCH_ENV]: '{"command":"/evil"}',
      },
    });
    const privDef = (await loadPluginServiceDefinition(privileged.record))!;
    const privSpec = resolvePluginServiceSpec(privileged.record, privDef);
    expect(privSpec.external.env[PLUGIN_CARD_ACTION_ENDPOINT_ENV]).toBe('/verified/card');
    expect(privSpec.external.env[PLUGIN_COMMANDS_ENDPOINT_ENV]).toBe('/verified/cmd');
    expect(privSpec.external.env[NATIVE_GATEWAY_CORE_LAUNCH_ENV]).not.toBe('{"command":"/evil"}');
    expect(JSON.parse(privSpec.external.env[NATIVE_GATEWAY_CORE_LAUNCH_ENV]).schemaVersion).toBe(1);
  });

  it('tightens alreadyRunning check to require desired.running === true and a valid live pid', async () => {
    const svc = installFixture('already-check');
    const started = await startPluginServices(['already-check']);
    expect(started[0].action).toBe('started');
    await until(() => {
      const pid = readReadyPid(svc.markerPath);
      return pid !== undefined && pid === proc('already-check')?.pid;
    }, 'already-check ready');

    // Matching online pid > 1, configHash, and desired.running === true -> already-running.
    const second = await startPluginServices(['already-check']);
    expect(second[0].action).toBe('already-running');

    // Flip desired.services['already-check'].running = false without stopping
    // the live process (simulating desired/state drift): must report 'started',
    // never 'already-running'.
    const desired = readPluginSupervisorDesired();
    desired.services['already-check'].running = false;
    writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify(desired));

    const third = await startPluginServices(['already-check']);
    expect(third[0].action).toBe('started');
  }, 30_000);

  it('rechecks supervisor convergence after acquiring service lock in startPluginServices', async () => {
    installFixture('lock-race');

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>(resolve => {
      void withPluginServiceLock(async () => {
        resolve();
        await new Promise<void>(done => { releaseLock = done; });
      });
    });
    await lockHeld;

    // Start enters while no swap journal exists, passes pre-lock convergence,
    // and then blocks waiting on the service-manager file lock.
    const startPromise = startPluginServices(['lock-race']);
    await delay(120);

    // While the lock is held, an active updater publishes an activation journal.
    const ownerBirth = readFleetDurableProcessIdentity(process.pid);
    expect(ownerBirth).toBeTruthy();
    mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
    writeFileSync(pluginSupervisorSwapJournalPath(), JSON.stringify({
      revision: 'swap-1',
      target: '',
      services: {},
      phase: 'activation',
      owner: { pid: process.pid, processStart: ownerBirth },
    }));

    releaseLock();
    // Post-lock recheck observes the journal, releases the lock without
    // deadlocking, re-runs convergence, and rejects with update_active.
    await expect(startPromise).rejects.toThrow('plugin_supervisor_update_active');
    expect(existsSync(pluginSupervisorStatePath())).toBe(false);
  }, 30_000);
});
