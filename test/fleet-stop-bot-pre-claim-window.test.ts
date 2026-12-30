import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  acknowledgeFleetCommand,
  clearPendingBotCommands,
  enqueueFleetCommand,
  readFleetCommands,
} from '../src/core/fleet-command-queue.js';
import { mutateFleetState, readFleetState, writeFleetState } from '../src/core/fleet-state-store.js';
import { FleetSupervisor, pidAlive } from '../src/core/fleet-supervisor.js';
import { fleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import {
  spawnSyncTsEvalWithRepoImports,
  spawnSyncTsScript,
  spawnTsEvalWithRepoImports,
} from './helpers/ts-runner.js';

const REPO_ROOT = process.cwd();
const CLI_ENTRY = resolve(REPO_ROOT, 'src/cli.ts');
const SUPERVISOR_MOD_URL = pathToFileURL(resolve(REPO_ROOT, 'src/core/fleet-supervisor.ts')).href;
const RUNTIME_MOD_URL = pathToFileURL(resolve(REPO_ROOT, 'src/core/fleet-runtime.ts')).href;
const QUEUE_MOD_URL = pathToFileURL(resolve(REPO_ROOT, 'src/core/fleet-command-queue.ts')).href;

const tmpDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

function makeTempHome(prefix: string): { home: string; configDir: string; distDir: string; markerDir: string } {
  const home = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(home);
  const configDir = join(home, '.botmux');
  const distDir = join(home, 'dist');
  const markerDir = join(home, 'markers');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(distDir, { recursive: true, mode: 0o700 });
  mkdirSync(markerDir, { recursive: true, mode: 0o700 });
  return { home, configDir, distDir, markerDir };
}

function writeFakeDaemon(distDir: string, markerDir: string, options: { trapSigtermMs?: number } = {}): void {
  const trapMs = options.trapSigtermMs ?? 0;
  const source = [
    `import { appendFileSync } from 'node:fs';`,
    `import { join } from 'node:path';`,
    `const idx = process.env.BOTMUX_BOT_INDEX ?? 'unknown';`,
    `const markerDir = ${JSON.stringify(markerDir)};`,
    `appendFileSync(join(markerDir, 'spawn-' + idx + '.log'), String(process.pid) + '\\n');`,
    `process.on('SIGTERM', () => {`,
    `  appendFileSync(join(markerDir, 'sigterm-' + idx + '.log'), String(process.pid) + '\\n');`,
    trapMs > 0
      ? `  setTimeout(() => process.exit(90), ${trapMs});`
      : `  process.exit(90);`,
    `});`,
    `setInterval(() => {}, 1000);`,
  ].join('\n');
  writeFileSync(join(distDir, 'index-daemon.js'), source);
}

function readMarkerLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(30);
  }
  return predicate();
}

function runCliInHome(home: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSyncTsScript(CLI_ENTRY, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: home,
      BOTMUX_FENCED_RUN: '1',
      BACKEND_TYPE: 'pty',
      BOTMUX_TOPIC_SEARCH: '0',
      BOTMUX_BUGFIX_BOT: '0',
    },
  });
  return {
    status: res.status,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

/**
 * Spawn a real supervisor child process inside an isolated HOME, mirroring
 * `src/index-supervisor.ts`'s pre-claim bootstrap + SIGHUP peek-and-ack drain
 * loop. When `gateFile` is provided, the child stays in its pre-claim window
 * (before `claimFleetOwnership()`) until the test creates `gateFile`.
 */
function spawnBootstrappingSupervisor(opts: {
  home: string;
  distDir: string;
  gateFile?: string;
  readyFile?: string;
  drainEnteredFile?: string;
  killTimeoutMs?: number;
}): ChildProcess {
  const script = `
import { existsSync, writeFileSync } from 'node:fs';
import { FleetSupervisor } from ${JSON.stringify(SUPERVISOR_MOD_URL)};
import { fleetStatePath, fleetCommandPath, resolveFleetBots } from ${JSON.stringify(RUNTIME_MOD_URL)};
import { readFleetCommands } from ${JSON.stringify(QUEUE_MOD_URL)};

const gateFile = ${JSON.stringify(opts.gateFile ?? '')};
const readyFile = ${JSON.stringify(opts.readyFile ?? '')};
const drainEnteredFile = ${JSON.stringify(opts.drainEnteredFile ?? '')};
const distDir = ${JSON.stringify(opts.distDir)};
const killTimeoutMs = ${JSON.stringify(opts.killTimeoutMs ?? 5000)};

const members = resolveFleetBots();
const supervisor = new FleetSupervisor({
  statePath: fleetStatePath(),
  commandPath: fleetCommandPath(),
  distDir,
  daemonEnv: { ...process.env },
  cwd: ${JSON.stringify(join(opts.home, '.botmux'))},
  killTimeoutMs,
  log: () => {},
});

let shuttingDown = false;
let started = false;
let draining = false;
let drainAgain = false;

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await supervisor.stopAll();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

const drain = async () => {
  if (shuttingDown) return;
  if (!started) { drainAgain = true; return; }
  if (draining) { drainAgain = true; return; }
  draining = true;
  try {
    do {
      drainAgain = false;
      const commands = readFleetCommands(fleetCommandPath());
      if (commands.length > 0) {
        if (drainEnteredFile) writeFileSync(drainEnteredFile, JSON.stringify(commands.map(c => c.id)));
        await supervisor.drainCommands(commands);
      }
    } while (drainAgain);
  } finally {
    draining = false;
  }
};
process.on('SIGHUP', () => void drain());

if (readyFile) writeFileSync(readyFile, String(process.pid));

if (gateFile) {
  while (!existsSync(gateFile)) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

if (!supervisor.start(members)) {
  process.exit(0);
}
started = true;
if (drainAgain || readFleetCommands(fleetCommandPath()).length > 0) {
  void drain();
}
`;
  const child = spawnTsEvalWithRepoImports(script, {
    cwd: REPO_ROOT,
    stdio: 'ignore',
    env: {
      ...process.env,
      HOME: opts.home,
      BOTMUX_FENCED_RUN: '1',
      BACKEND_TYPE: 'pty',
      BOTMUX_TOPIC_SEARCH: '0',
      BOTMUX_BUGFIX_BOT: '0',
    },
  });
  spawnedChildren.push(child);
  return child;
}

async function stopChildCleanly(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch { /* gone */ }
  const exited = await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5000);
  if (!exited) {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 2000);
  }
}

afterEach(async () => {
  for (const child of spawnedChildren.splice(0)) {
    await stopChildCleanly(child);
  }
  for (const dir of tmpDirs.splice(0)) {
    // Reap any leftover fake daemon PIDs recorded in fleet-state.json before deleting temp HOME.
    const state = readFleetState(join(dir, '.botmux', 'fleet-state.json'));
    for (const proc of state?.procs ?? []) {
      if (proc.pid > 1 && pidAlive(proc.pid)) {
        try { process.kill(proc.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('fleet stop-bot pre-claim bootstrap window & crash-safe drain (#5004)', () => {
  it('honors stop-bot issued during pre-claim slow bootstrap and lets subsequent start-bot spawn it', async () => {
    const { home, configDir, distDir, markerDir } = makeTempHome('botmux-5004-preclaim-');
    writeFakeDaemon(distDir, markerDir);
    const appA = 'cli_preclaim_a';
    const appB = 'cli_preclaim_b';
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([
      { name: 'preclaim-a', larkAppId: appA, backendType: 'pty', apiOnly: true },
      { name: 'preclaim-b', larkAppId: appB, backendType: 'pty', apiOnly: true },
    ]));

    const readyFile = join(home, 'supervisor-booting');
    const gateFile = join(home, 'release-claim');
    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');

    // Start real supervisor held in its pre-claim bootstrap window.
    const sup = spawnBootstrappingSupervisor({ home, distDir, readyFile, gateFile });
    expect(await waitFor(() => existsSync(readyFile), 10_000)).toBe(true);
    // Still pre-claim: fleet-state.json has not been claimed yet.
    expect(readFleetState(statePath)).toBeNull();

    // Real CLI `stop-bot` during pre-claim window.
    const stopRes = runCliInHome(home, ['stop-bot', appA, '--json']);
    expect(stopRes.status, stopRes.stderr).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toMatchObject({
      ok: true,
      state: 'already-stopped',
    });
    // Durable stop intent must be persisted on disk while supervisor has not claimed yet.
    expect(readFleetCommands(commandPath)).toMatchObject([
      { op: 'stop-bot', appId: appA },
    ]);

    // Release the delayed supervisor so it proceeds to claimFleetOwnership() + start().
    writeFileSync(gateFile, 'go');

    // The supervisor can publish a live PID before the child runs its first line.
    const peerMarker = join(markerDir, 'spawn-1.log');
    const peerReady = await waitFor(() => {
      const s = readFleetState(statePath);
      const b = s?.procs.find((p) => p.appId === appB);
      return Boolean(s && s.supervisorPid === sup.pid && b?.status === 'online' && pidAlive(b.pid)
        && readMarkerLines(peerMarker).length > 0 && readFleetCommands(commandPath).length === 0);
    }, 10_000);
    expect(peerReady).toBe(true);

    // Bot A must NOT have been spawned at all; Bot B must be online.
    const stateAfterBoot = readFleetState(statePath)!;
    const rowA = stateAfterBoot.procs.find((p) => p.appId === appA);
    const rowB = stateAfterBoot.procs.find((p) => p.appId === appB);
    expect(rowA?.status).toBe('stopped');
    expect(rowA?.pid ?? 0).toBe(0);
    expect(readMarkerLines(join(markerDir, 'spawn-0.log'))).toHaveLength(0);
    expect(rowB?.status).toBe('online');
    expect(pidAlive(rowB!.pid)).toBe(true);
    expect(readMarkerLines(peerMarker)).toEqual([String(rowB!.pid)]);
    // Honored stop-bot command must be cleanly acknowledged once bot A is durably stopped.
    expect(readFleetCommands(commandPath)).toEqual([]);

    // Explicit `start-bot` afterwards lifts the stop intent and spawns bot A cleanly.
    const startRes = runCliInHome(home, ['start-bot', appA, '--json']);
    expect(startRes.status, startRes.stderr).toBe(0);
    expect(JSON.parse(startRes.stdout)).toMatchObject({
      ok: true,
      state: 'started',
    });

    const startedMarker = join(markerDir, 'spawn-0.log');
    const started = await waitFor(
      () => readMarkerLines(startedMarker).length > 0 && readFleetCommands(commandPath).length === 0,
      10_000,
    );
    expect(started).toBe(true);
    const rowAAfterStart = readFleetState(statePath)!.procs.find((p) => p.appId === appA);
    expect(rowAAfterStart?.status).toBe('online');
    expect(pidAlive(rowAAfterStart!.pid)).toBe(true);
    expect(readMarkerLines(startedMarker)).toEqual([String(rowAAfterStart!.pid)]);
    expect(readFleetCommands(commandPath)).toEqual([]);

    await stopChildCleanly(sup);
  }, 45_000);

  it('honors pre-claim stop-bot on a staggered (>8 bots) fleet without scheduling the stopped bot', async () => {
    const { home, configDir, distDir, markerDir } = makeTempHome('botmux-5004-stagger-');
    writeFakeDaemon(distDir, markerDir);
    const bots = Array.from({ length: 10 }, (_, i) => ({
      name: `stagger-bot-${i}`,
      larkAppId: `cli_stagger_${i}`,
      backendType: 'pty',
      apiOnly: true,
    }));
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify(bots));

    const readyFile = join(home, 'supervisor-booting');
    const gateFile = join(home, 'release-claim');
    const statePath = join(configDir, 'fleet-state.json');

    const sup = spawnBootstrappingSupervisor({ home, distDir, readyFile, gateFile });
    expect(await waitFor(() => existsSync(readyFile), 10_000)).toBe(true);

    const stopRes = runCliInHome(home, ['stop-bot', 'cli_stagger_9', '--json']);
    expect(stopRes.status, stopRes.stderr).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toMatchObject({ ok: true, state: 'already-stopped' });

    writeFileSync(gateFile, 'go');

    const allNineOnline = await waitFor(() => {
      const procs = readFleetState(statePath)?.procs ?? [];
      const onlineCount = procs.filter((p) => p.appId !== 'cli_stagger_9' && p.status === 'online' && pidAlive(p.pid)).length;
      return onlineCount === 9;
    }, 15_000);
    expect(allNineOnline).toBe(true);
    await delay(400);

    const row9 = readFleetState(statePath)?.procs.find((p) => p.appId === 'cli_stagger_9');
    expect(row9?.status).toBe('stopped');
    expect(row9?.pid ?? 0).toBe(0);
    expect(readMarkerLines(join(markerDir, 'spawn-9.log'))).toHaveLength(0);

    await stopChildCleanly(sup);
  }, 45_000);

  it('preserves stop intent across SIGKILL mid-drain so the recovered supervisor retires the orphan without respawning', async () => {
    const { home, configDir, distDir, markerDir } = makeTempHome('botmux-5004-sigkill-');
    // Trap SIGTERM briefly (2.5s) so stopOneBot stays in-flight long enough for a
    // deterministic SIGKILL of the supervisor mid-drain.
    writeFakeDaemon(distDir, markerDir, { trapSigtermMs: 2500 });
    const appA = 'cli_sigkill_a';
    const appB = 'cli_sigkill_b';
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([
      { name: 'sigkill-a', larkAppId: appA, backendType: 'pty', apiOnly: true },
      { name: 'sigkill-b', larkAppId: appB, backendType: 'pty', apiOnly: true },
    ]));

    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');
    const drainEnteredFile = join(home, 'drain-entered');

    const sup1 = spawnBootstrappingSupervisor({
      home,
      distDir,
      drainEnteredFile,
      killTimeoutMs: 10_000,
    });

    const bothOnline = await waitFor(() => {
      const s = readFleetState(statePath);
      const a = s?.procs.find((p) => p.appId === appA);
      const b = s?.procs.find((p) => p.appId === appB);
      return Boolean(
        s && s.supervisorPid === sup1.pid
        && a?.status === 'online' && pidAlive(a.pid)
        && b?.status === 'online' && pidAlive(b.pid),
      );
    }, 10_000);
    expect(bothOnline).toBe(true);
    const originalPidA = readFleetState(statePath)!.procs.find((p) => p.appId === appA)!.pid;

    // Enqueue stop-bot + send SIGHUP via real stopBotViaSupervisor (timeoutMs=0 so
    // it returns right after signaling without blocking our SIGKILL timing).
    const stopDispatch = spawnSyncTsEvalWithRepoImports(`
      import { stopBotViaSupervisor } from ${JSON.stringify(RUNTIME_MOD_URL)};
      const r = stopBotViaSupervisor(${JSON.stringify(appA)}, () => 'sigkill-stop-1', () => new Date().toISOString(), 0);
      console.log(JSON.stringify(r));
    `, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
    });
    expect(stopDispatch.status, String(stopDispatch.stderr ?? '')).toBe(0);

    // Wait until sup1 has entered drainCommands AND signaled bot A, then SIGKILL sup1
    // BEFORE stopOneBot can finish and acknowledge the command.
    expect(await waitFor(
      () => existsSync(drainEnteredFile) && readMarkerLines(join(markerDir, 'sigterm-0.log')).length >= 1,
      10_000,
    )).toBe(true);
    sup1.kill('SIGKILL');
    expect(await waitFor(() => sup1.exitCode !== null || sup1.signalCode !== null, 5000)).toBe(true);

    // Crash-safe drain invariant (P3): stop-bot MUST still be durable on disk after SIGKILL!
    expect(readFleetCommands(commandPath)).toMatchObject([
      { id: 'sigkill-stop-1', op: 'stop-bot', appId: appA },
    ]);

    // Recovery supervisor boots against the same HOME.
    const sup2 = spawnBootstrappingSupervisor({
      home,
      distDir,
      killTimeoutMs: 5000,
    });

    // Wait until sup2 owns the fleet, original bot A orphan is gone, bot A is stopped,
    // bot B is online under a fresh generation, and the stop command is acknowledged.
    const recovered = await waitFor(() => {
      const s = readFleetState(statePath);
      const a = s?.procs.find((p) => p.appId === appA);
      const b = s?.procs.find((p) => p.appId === appB);
      return Boolean(
        s && s.supervisorPid === sup2.pid
        && !pidAlive(originalPidA)
        && a?.status === 'stopped' && a.pid === 0
        && b?.status === 'online' && pidAlive(b.pid)
        && readFleetCommands(commandPath).length === 0,
      );
    }, 15_000);
    expect(recovered).toBe(true);
    await delay(300);

    // Bot A was spawned ONLY once (by sup1); sup2 NEVER respawned it.
    expect(readMarkerLines(join(markerDir, 'spawn-0.log'))).toHaveLength(1);
    const finalRowA = readFleetState(statePath)!.procs.find((p) => p.appId === appA);
    expect(finalRowA?.status).toBe('stopped');
    expect(finalRowA?.pid ?? 0).toBe(0);

    await stopChildCleanly(sup2);
  }, 45_000);

  it('handles truly stopped fleet without hangs and clears stale bot commands on explicit restart', () => {
    const { home, configDir } = makeTempHome('botmux-5004-down-');
    const appA = 'cli_down_a';
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([
      { name: 'down-a', larkAppId: appA, backendType: 'pty', apiOnly: true },
    ]));
    const commandPath = join(configDir, 'fleet-commands.json');

    const t0 = Date.now();
    const stopRes = runCliInHome(home, ['stop-bot', appA, '--json']);
    const elapsedMs = Date.now() - t0;

    expect(stopRes.status, stopRes.stderr).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toMatchObject({
      ok: true,
      state: 'already-stopped',
    });
    // Must return promptly with zero polling hang when no supervisor is alive.
    expect(elapsedMs).toBeLessThan(15_000);
    expect(readFleetCommands(commandPath)).toMatchObject([
      { op: 'stop-bot', appId: appA },
    ]);

    // Group member ops must survive clearPendingBotCommands while stale single-bot
    // commands are cleared before an explicit fleet-wide restart.
    enqueueFleetCommand(commandPath, {
      id: 'member-1',
      op: 'stop-member',
      name: 'wecom-aaaaaaaaaaaa',
      appId: '',
      botIndex: -1,
      at: '2026-12-13T00:00:00.000Z',
    });
    expect(clearPendingBotCommands(commandPath)).toBe(1);
    expect(readFleetCommands(commandPath).map((c) => c.id)).toEqual(['member-1']);
  }, 30_000);

  it('acknowledging a completed stop-bot by id never clobbers a newer start-bot for the same bot', () => {
    const { configDir } = makeTempHome('botmux-5004-ack-');
    const commandPath = join(configDir, 'fleet-commands.json');

    enqueueFleetCommand(commandPath, {
      id: 'stop-old',
      op: 'stop-bot',
      name: 'botmux-0',
      appId: 'cli_a',
      botIndex: 0,
      at: '2026-12-13T00:00:01.000Z',
    });
    // A newer start-bot arrives while stop-old is still executing.
    enqueueFleetCommand(commandPath, {
      id: 'start-new',
      op: 'start-bot',
      name: 'botmux-0',
      appId: 'cli_a',
      botIndex: 0,
      at: '2026-12-13T00:00:02.000Z',
    });

    // When stop-old finishes and acknowledges its own id, start-new stays intact.
    expect(acknowledgeFleetCommand(commandPath, 'stop-old')).toBe(false);
    expect(readFleetCommands(commandPath).map((c) => [c.id, c.op])).toEqual([
      ['start-new', 'start-bot'],
    ]);
    expect(acknowledgeFleetCommand(commandPath, 'start-new')).toBe(true);
    expect(readFleetCommands(commandPath)).toEqual([]);
  });

  it('drainCommands removes a completed stop-bot by id so a live drain converges', async () => {
    const { configDir } = makeTempHome('botmux-5004-drain-ack-');
    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');
    writeFleetState(statePath, {
      supervisorPid: 0,
      supervisorStartedAt: '',
      procs: [{
        name: 'botmux-0', appId: 'cli_ack', pid: 0, generation: 1, status: 'stopped',
        restarts: 0, lastExitCode: null, startedAt: new Date().toISOString(),
      }],
    });
    const sup = new FleetSupervisor({
      statePath,
      commandPath,
      distDir: configDir,
      daemonEnv: {},
      cwd: configDir,
      log: () => {},
    });
    const cmd = {
      id: 'stop-done-1', op: 'stop-bot' as const, name: 'botmux-0', appId: 'cli_ack',
      botIndex: 0, at: new Date().toISOString(),
    };
    enqueueFleetCommand(commandPath, cmd);

    await sup.drainCommands([cmd]);

    // A normally completed live drain must acknowledge (remove) the command;
    // otherwise it lingers and is re-honored on every later restart.
    expect(readFleetCommands(commandPath)).toEqual([]);
  });

  it('keeps queue order across a rename: an older start under the old name cannot resurrect after the latest stop', async () => {
    const { home, configDir, distDir, markerDir } = makeTempHome('botmux-5004-rename-order-');
    writeFakeDaemon(distDir, markerDir);
    const appX = 'cli_rename_order';
    // The bot was renamed from botmux-old-name to botmux-new-name (same appId).
    writeFileSync(join(configDir, 'bots.json'), JSON.stringify([
      { name: 'botmux-new-name', larkAppId: appX, backendType: 'pty', apiOnly: true },
    ]));
    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');
    // Crash residue: an un-acked start for the OLD name, followed by the newest
    // stop for the NEW name (same appId) enqueued during a down window.
    writeFileSync(commandPath, JSON.stringify({ commands: [
      { id: 'old-start-1', op: 'start-bot', name: 'botmux-old-name', appId: appX, botIndex: 0, at: '2026-12-13T00:00:01.000Z' },
      { id: 'new-stop-1', op: 'stop-bot', name: 'botmux-new-name', appId: appX, botIndex: 0, at: '2026-12-13T00:00:02.000Z' },
    ] }, null, 2), { mode: 0o600 });

    const sup = spawnBootstrappingSupervisor({ home, distDir });

    // Latest intent is stop: once boot + ordered drain settle, no process for
    // the appId may be alive under EITHER name and the queue must be drained.
    const settled = await waitFor(() => {
      const s = readFleetState(statePath);
      if (!s || s.supervisorPid !== sup.pid) return false;
      const appRows = s.procs.filter((p) => p.appId === appX);
      const anyAlive = appRows.some((p) => p.pid > 1 && pidAlive(p.pid));
      return !anyAlive && readFleetCommands(commandPath).length === 0;
    }, 15_000);
    expect(settled).toBe(true);
    await delay(300);
    const s = readFleetState(statePath)!;
    const appRows = s.procs.filter((p) => p.appId === appX);
    expect(appRows.some((p) => p.status === 'online')).toBe(false);
    for (const p of appRows) expect(pidAlive(p.pid)).toBe(false);
    expect(readFleetCommands(commandPath)).toEqual([]);

    await stopChildCleanly(sup);
  }, 45_000);

  it('a stop carrying a non-empty App ID never matches a different bot that reused the old name', async () => {
    const { configDir, distDir, markerDir } = makeTempHome('botmux-5004-name-reuse-');
    writeFakeDaemon(distDir, markerDir);
    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');
    // Bot A (cli_a) was renamed away from `botmux-shared`; a different bot B
    // (cli_b) now reuses that exact name. A stale stop for A still carries the
    // OLD name + A's App ID.
    const specA = { name: 'botmux-a-renamed', appId: 'cli_a', botIndex: 0 };
    const specB = { name: 'botmux-shared', appId: 'cli_b', botIndex: 1 };
    enqueueFleetCommand(commandPath, {
      id: 'stale-stop-a', op: 'stop-bot', name: 'botmux-shared', appId: 'cli_a',
      botIndex: 0, at: '2026-12-13T00:00:00.000Z',
    });

    const sup = new FleetSupervisor({
      statePath,
      commandPath,
      distDir,
      daemonEnv: {},
      cwd: configDir,
      log: () => {},
    });
    try {
      sup.start([specA, specB]);
      // Give the synchronous cold spawn a tick to publish liveness.
      await waitFor(() => {
        const s = readFleetState(statePath);
        const b = s?.procs.find((p) => p.appId === 'cli_b');
        return Boolean(b && b.pid > 1 && pidAlive(b.pid));
      }, 10_000);

      const s = readFleetState(statePath)!;
      const rowA = s.procs.find((p) => p.appId === 'cli_a');
      const rowB = s.procs.find((p) => p.appId === 'cli_b');
      // The stop is honored for its true App ID (A, now renamed) …
      expect(rowA?.status).toBe('stopped');
      expect(rowA?.pid ?? 0).toBe(0);
      // … but the peer B that reused the name must be spawned and stay alive.
      expect(rowB?.status).toBe('online');
      expect(pidAlive(rowB!.pid)).toBe(true);
      // The single stop command was acknowledged after honoring cli_a.
      expect(readFleetCommands(commandPath)).toEqual([]);
    } finally {
      await sup.stopAll();
    }
  }, 30_000);

  it('a later live drain never replays an in-flight start-owned stop beside an unrelated start', async () => {
    const { configDir, distDir, markerDir } = makeTempHome('botmux-5004-inflight-drain-');
    // Trap SIGTERM long enough to keep start()'s orphan retirement in flight while
    // we drive a second, live-SIGHUP-style drain.
    writeFakeDaemon(distDir, markerDir, { trapSigtermMs: 2500 });
    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');
    const stopCmd = {
      id: 'stale-stop-a', op: 'stop-bot' as const, name: 'botmux-shared', appId: 'cli_a',
      botIndex: 0, at: '2026-12-13T00:00:00.000Z',
    };

    // A live trapped orphan still carries A's App ID under the shared name.
    const orphan = spawn(process.execPath, [join(distDir, 'index-daemon.js')], { stdio: 'ignore' });
    spawnedChildren.push(orphan);
    await delay(400);
    expect(orphan.pid && pidAlive(orphan.pid)).toBe(true);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999,
      supervisorStartedAt: 'prior',
      procs: [{
        name: 'botmux-shared', appId: 'cli_a', pid: orphan.pid!, generation: 1, status: 'online',
        restarts: 0, lastExitCode: null, startedAt: 'T',
      }],
    }));
    enqueueFleetCommand(commandPath, stopCmd);

    const specA = { name: 'botmux-a-renamed', appId: 'cli_a', botIndex: 0 };
    const specB = { name: 'botmux-shared', appId: 'cli_b', botIndex: 1 };
    const sup = new FleetSupervisor({
      statePath,
      commandPath,
      distDir,
      daemonEnv: {},
      cwd: configDir,
      killTimeoutMs: 10_000,
      log: () => {},
    });
    try {
      sup.start([specA, specB]);

      // A later unrelated `start-bot C` triggers a live-SIGHUP drain that still
      // sees the not-yet-acked stop. Every drain must skip the in-flight id so
      // its name-keyed stopOneBot cannot clear peer B's spawn retry.
      const startC = {
        id: 'start-c', op: 'start-bot' as const, name: 'botmux-c', appId: 'cli_c',
        botIndex: 2, at: '2026-12-13T00:00:03.000Z',
      };
      await sup.drainCommands([stopCmd, startC]);

      // The unrelated start C is carried out immediately …
      const cOnline = await waitFor(() => {
        const c = readFleetState(statePath)?.procs.find((p) => p.appId === 'cli_c');
        return Boolean(c && c.status === 'online' && pidAlive(c.pid));
      }, 10_000);
      expect(cOnline).toBe(true);

      // … the trapped A orphan is eventually retired …
      expect(await waitFor(() => orphan.pid !== undefined && !pidAlive(orphan.pid), 12_000)).toBe(true);
      // … and the name-reusing peer B is admitted once the orphan clears.
      const bOnline = await waitFor(() => {
        const b = readFleetState(statePath)?.procs.find((p) => p.appId === 'cli_b');
        return Boolean(b && b.status === 'online' && pidAlive(b.pid));
      }, 10_000);
      expect(bOnline).toBe(true);
      expect(await waitFor(() => readFleetCommands(commandPath).length === 0, 2_000)).toBe(true);
    } finally {
      await sup.stopAll();
      try { orphan.kill('SIGKILL'); } catch { /* gone */ }
    }
  }, 45_000);

  it('keeps a name-reusing peer startable when a failed start-side stop is retried by a live drain', async () => {
    const { configDir, distDir, markerDir } = makeTempHome('botmux-5004-failed-stop-retry-');
    writeFakeDaemon(distDir, markerDir, { trapSigtermMs: 2500 });
    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');
    const stopCmd = {
      id: 'stale-stop-a-retry', op: 'stop-bot' as const, name: 'botmux-shared', appId: 'cli_a',
      botIndex: 0, at: '2026-12-13T00:00:00.000Z',
    };
    const orphan = spawn(process.execPath, [join(distDir, 'index-daemon.js')], { stdio: 'ignore' });
    spawnedChildren.push(orphan);
    await delay(400);
    expect(orphan.pid && pidAlive(orphan.pid)).toBe(true);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999,
      supervisorStartedAt: 'prior',
      procs: [{
        name: 'botmux-shared', appId: 'cli_a', pid: orphan.pid!, generation: 1, status: 'online',
        restarts: 0, lastExitCode: null, startedAt: 'T',
      }],
    }));
    enqueueFleetCommand(commandPath, stopCmd);

    // Fail only the first real orphan inspection, then restore the production
    // runtime. This drives the same durable retry path as a transient identity
    // verification failure without reaching into FleetSupervisor internals.
    let failFirstOrphanInspection = true;
    const combined = fleetProcessIdentityRuntime.readIdentityAndCommandLine;
    const sup = new FleetSupervisor({
      statePath,
      commandPath,
      distDir,
      daemonEnv: {},
      cwd: configDir,
      killTimeoutMs: 10_000,
      log: () => {},
      processIdentityRuntime: {
        ...fleetProcessIdentityRuntime,
        readIdentityAndCommandLine: (pid, recordedProcessStart, timeoutMs) => {
          if (pid === orphan.pid && failFirstOrphanInspection) {
            failFirstOrphanInspection = false;
            return undefined;
          }
          return combined?.(pid, recordedProcessStart, timeoutMs) ?? 'unsupported';
        },
      },
    });
    try {
      sup.start([
        { name: 'botmux-a-renamed', appId: 'cli_a', botIndex: 0 },
        { name: 'botmux-shared', appId: 'cli_b', botIndex: 1 },
      ]);
      // The injected inspection fails before retireUnowned's first await. A
      // macrotask drains the rejection/finally chain without asserting log text.
      await delay(0);
      expect(failFirstOrphanInspection).toBe(false);
      expect(pidAlive(orphan.pid!)).toBe(true);
      expect(readFleetCommands(commandPath).map(command => command.id)).toEqual([stopCmd.id]);

      // An unrelated command drives the post-failure live drain. The retry must
      // retire A by its strict App ID without cancelling B's same-name retry.
      enqueueFleetCommand(commandPath, {
        id: 'start-c-after-failure', op: 'start-bot', name: 'botmux-c', appId: 'cli_c',
        botIndex: 2, at: '2026-12-13T00:00:03.000Z',
      });
      await sup.drainCommands(readFleetCommands(commandPath));

      expect(await waitFor(() => orphan.pid !== undefined && !pidAlive(orphan.pid), 12_000)).toBe(true);
      for (const appId of ['cli_b', 'cli_c']) {
        expect(await waitFor(() => {
          const row = readFleetState(statePath)?.procs.find(proc => proc.appId === appId);
          return Boolean(row && row.status === 'online' && pidAlive(row.pid));
        }, 10_000)).toBe(true);
      }
      expect(await waitFor(() => readFleetCommands(commandPath).length === 0, 2_000)).toBe(true);
    } finally {
      await sup.stopAll();
      try { orphan.kill('SIGKILL'); } catch { /* gone */ }
    }
  }, 45_000);

  for (const mode of ['owned-child', 'restart-backoff'] as const) {
    it(`keeps stop durable when an App-ID conflict hides ${mode}, then retries after identity is restored`, async () => {
      const { configDir, distDir, markerDir } = makeTempHome(`botmux-5004-hidden-${mode}-`);
      writeFakeDaemon(distDir, markerDir);
      const statePath = join(configDir, 'fleet-state.json');
      const commandPath = join(configDir, 'fleet-commands.json');
      const sup = new FleetSupervisor({
        statePath, commandPath, distDir, daemonEnv: {}, cwd: configDir, killTimeoutMs: 100,
        policy: { maxRestarts: 10, restartDelayMs: 1200 }, log: () => {},
      });
      let firstPid = 0;
      try {
        sup.start([{ name: 'botmux-shared', appId: 'cli_a', botIndex: 0 }]);
        expect(await waitFor(() => {
          firstPid = readFleetState(statePath)?.procs[0]?.pid ?? 0;
          return firstPid > 1 && pidAlive(firstPid);
        })).toBe(true);
        if (mode === 'restart-backoff') {
          process.kill(firstPid, 'SIGKILL');
          expect(await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'launching')).toBe(true);
        }

        // Controlled half-write: A still owns the child/backoff and known spec,
        // but the durable name row temporarily says B. Stop must not ack a guess.
        mutateFleetState(statePath, cur => {
          cur.procs.find(proc => proc.name === 'botmux-shared')!.appId = 'cli_b';
          return cur;
        });
        const id = `stop-hidden-${mode}`;
        enqueueFleetCommand(commandPath, {
          id, op: 'stop-bot', name: 'botmux-shared', appId: 'cli_a', botIndex: 0,
          at: new Date().toISOString(),
        });
        await sup.drainCommands(readFleetCommands(commandPath));
        expect(readFleetCommands(commandPath).map(command => command.id)).toEqual([id]);
        if (mode === 'owned-child') expect(pidAlive(firstPid)).toBe(true);

        // Once the durable identity is coherent, the same command retries through
        // the normal owned path and actually stops/cancels A before acknowledgement.
        mutateFleetState(statePath, cur => {
          cur.procs.find(proc => proc.name === 'botmux-shared')!.appId = 'cli_a';
          return cur;
        });
        await sup.drainCommands(readFleetCommands(commandPath));
        expect(await waitFor(() => readFleetCommands(commandPath).length === 0, 2_000)).toBe(true);
        if (mode === 'owned-child') {
          expect(await waitFor(() => !pidAlive(firstPid))).toBe(true);
        } else {
          await delay(1300);
          expect(readFleetState(statePath)?.procs[0]).toMatchObject({ appId: 'cli_a', status: 'stopped', pid: 0 });
        }
      } finally {
        await sup.stopAll();
        if (firstPid > 1 && pidAlive(firstPid)) {
          try { process.kill(firstPid, 'SIGKILL'); } catch { /* gone */ }
        }
      }
    }, 30_000);
  }

  it('does not acknowledge a synthetic-spec stop for a stale live non-daemon', async () => {
    const { configDir, distDir, markerDir } = makeTempHome('botmux-5004-synthetic-stale-');
    writeFakeDaemon(distDir, markerDir);
    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');
    const sup = new FleetSupervisor({
      statePath, commandPath, distDir, daemonEnv: {}, cwd: configDir, killTimeoutMs: 100, log: () => {},
    });
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    spawnedChildren.push(unrelated);
    await delay(100);
    try {
      sup.start([{ name: 'botmux-shared', appId: 'cli_b', botIndex: 1 }]);
      expect(await waitFor(() => readFleetState(statePath)?.procs[0]?.status === 'online')).toBe(true);
      await sup.stopOneBot('botmux-shared');
      mutateFleetState(statePath, cur => {
        const row = cur.procs.find(proc => proc.name === 'botmux-shared')!;
        row.appId = 'cli_a';
        row.pid = unrelated.pid!;
        row.status = 'online';
        row.generation += 1;
        delete row.processStart;
        return cur;
      });
      enqueueFleetCommand(commandPath, {
        id: 'stop-a-stale', op: 'stop-bot', name: 'botmux-shared', appId: 'cli_a', botIndex: 0,
        at: new Date().toISOString(),
      });
      await sup.drainCommands(readFleetCommands(commandPath));

      expect(pidAlive(unrelated.pid!)).toBe(true);
      expect(readFleetCommands(commandPath).map(command => command.id)).toEqual(['stop-a-stale']);
      const row = readFleetState(statePath)?.procs.find(proc => proc.name === 'botmux-shared');
      expect(row?.pid).toBe(unrelated.pid);
      expect(row?.status).not.toBe('stopped');
    } finally {
      await sup.stopAll();
      try { unrelated.kill('SIGKILL'); } catch { /* gone */ }
    }
  }, 30_000);

  it('rejects a cross-App orphan join and retries A after B retirement settles', async () => {
    const { configDir, distDir, markerDir } = makeTempHome('botmux-5004-cross-app-orphan-');
    writeFakeDaemon(distDir, markerDir, { trapSigtermMs: 2000 });
    const statePath = join(configDir, 'fleet-state.json');
    const commandPath = join(configDir, 'fleet-commands.json');
    const orphanB = spawn(process.execPath, [join(distDir, 'index-daemon.js')], { stdio: 'ignore' });
    const orphanA = spawn(process.execPath, [join(distDir, 'index-daemon.js')], { stdio: 'ignore' });
    spawnedChildren.push(orphanA, orphanB);
    await delay(400);
    mutateFleetState(statePath, () => ({
      supervisorPid: 999_999,
      supervisorStartedAt: 'prior',
      procs: [{
        name: 'botmux-shared', appId: 'cli_b', pid: orphanB.pid!, generation: 7, status: 'online',
        restarts: 0, lastExitCode: null, startedAt: 'T',
      }],
    }));
    const sup = new FleetSupervisor({
      statePath, commandPath, distDir, daemonEnv: {}, cwd: configDir, killTimeoutMs: 5000, log: () => {},
    });
    try {
      sup.start([{ name: 'botmux-shared', appId: 'cli_b', botIndex: 1 }]);
      await delay(250);
      expect(pidAlive(orphanB.pid!)).toBe(true);
      mutateFleetState(statePath, cur => {
        const row = cur.procs.find(proc => proc.name === 'botmux-shared')!;
        row.appId = 'cli_a';
        row.pid = orphanA.pid!;
        row.generation = 8;
        row.status = 'online';
        delete row.processStart;
        return cur;
      });
      enqueueFleetCommand(commandPath, {
        id: 'stop-a-cross-dedupe', op: 'stop-bot', name: 'botmux-shared', appId: 'cli_a', botIndex: 0,
        at: new Date().toISOString(),
      });

      await sup.drainCommands(readFleetCommands(commandPath));
      expect(readFleetCommands(commandPath).map(command => command.id)).toEqual(['stop-a-cross-dedupe']);
      expect(pidAlive(orphanA.pid!)).toBe(true);
      expect(pidAlive(orphanB.pid!)).toBe(true);

      expect(await waitFor(() => !pidAlive(orphanB.pid!), 10_000)).toBe(true);
      // PID death can precede retireUnowned's 50ms confirmation/finally. Drive
      // real bounded retries until the B promise settles and one drain owns A.
      const retryDeadline = Date.now() + 10_000;
      while (readFleetCommands(commandPath).length > 0 && Date.now() < retryDeadline) {
        await sup.drainCommands(readFleetCommands(commandPath));
        if (readFleetCommands(commandPath).length > 0) await delay(25);
      }
      expect(readFleetCommands(commandPath)).toEqual([]);
      expect(await waitFor(() => !pidAlive(orphanA.pid!), 10_000)).toBe(true);
    } finally {
      await sup.stopAll();
      for (const child of [orphanA, orphanB]) {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
      }
    }
  }, 45_000);
});
