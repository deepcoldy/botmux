import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { FleetSupervisor } from '../src/core/fleet-supervisor.js';
import { fleetProcessIdentityRuntime, type FleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import { readFleetState, writeFleetState } from '../src/core/fleet-state-store.js';
import {
  legacyDingtalkFleetArgvMatches,
  legacyDingtalkFleetCommandEvidenceMatches,
  legacyDingtalkFleetCommandMatches,
  legacyDingtalkFleetRetirementSpec,
  LEGACY_DINGTALK_GATEWAY_KILL_TIMEOUT_MS,
} from '../src/core/legacy-dingtalk-fleet.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const children: ChildProcess[] = [];
const supervisors: FleetSupervisor[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
  for (const supervisor of supervisors.splice(0)) await supervisor.stopAll();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function legacyNameForConfig(file: string) {
  const canonical = join(realpathSync(dirname(file)), 'config.json');
  const configId = createHash('sha256').update(canonical).digest('hex');
  return `dingtalk-${configId.slice(0, 12)}`;
}

function legacyArgvFixture(prefix = 'botmux-dingtalk-retirement-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(root);
  const connection = join(root, 'connections', 'a'.repeat(64));
  mkdirSync(connection, { recursive: true });
  const file = join(connection, 'config.json');
  writeFileSync(file, '{legacy}\n', { mode: 0o600 });
  return { root, file, name: legacyNameForConfig(file) };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition not reached before timeout');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function realLegacyProcess(f: ReturnType<typeof legacyArgvFixture>, file = f.file) {
  const child = spawnTsScript(resolve('test/fixtures/legacy-dingtalk-child.mjs'), [
    'dingtalk', '--config', file,
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  await new Promise<void>((resolveReady, reject) => {
    child.stdout!.once('data', resolveReady);
    child.once('exit', code => reject(new Error(`legacy child exited early: ${code}`)));
  });
  const processStart = fleetProcessIdentityRuntime.readIdentity(child.pid!);
  expect(processStart).toBeDefined();
  const statePath = join(f.root, 'fleet-state.json');
  writeFleetState(statePath, {
    supervisorPid: 0,
    supervisorStartedAt: '',
    procs: [{
      name: f.name, appId: '', pid: child.pid!, generation: 1, status: 'online',
      restarts: 0, lastExitCode: null, startedAt: new Date().toISOString(), processStart,
    }],
  });
  return { child, statePath };
}

async function waitForRetirementOutcome(child: ChildProcess, logs: string[]): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null
      || logs.some(line => line.includes('leaving this member untouched'))) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('retirement neither completed nor failed');
}

describe('retired DingTalk fleet orphan recovery', () => {
  it.each([
    ['plain path', 'botmux-dingtalk-retirement-'],
    ['path with spaces', 'botmux dingtalk retirement '],
  ])('proves and retires the old external argv across two supervisor generations (%s)', async (_label, prefix) => {
    const f = legacyArgvFixture(prefix);
    const child = spawnTsScript(resolve('test/fixtures/legacy-dingtalk-child.mjs'), [
      'dingtalk', '--config', f.file,
    ], { stdio: ['ignore', 'pipe', 'inherit'] });
    children.push(child);
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', resolve);
      child.once('exit', code => reject(new Error(`legacy child exited early: ${code}`)));
    });
    const processStart = fleetProcessIdentityRuntime.readIdentity(child.pid!);
    expect(processStart).toBeDefined();
    const statePath = join(f.root, 'fleet-state.json');
    writeFleetState(statePath, {
      supervisorPid: 0,
      supervisorStartedAt: '',
      procs: [{
        name: f.name, appId: '', pid: child.pid!, generation: 1, status: 'online',
        restarts: 0, lastExitCode: null, startedAt: new Date().toISOString(), processStart,
      }],
    });
    const exited = once(child, 'exit');
    const first = new FleetSupervisor({
      statePath, distDir: f.root, daemonEnv: {}, cwd: f.root,
      resolveGroup: () => ({ members: [], indeterminate: [] }),
    });
    supervisors.push(first);
    expect(first.start([])).toBe(true);
    await exited;
    await waitFor(() => !readFleetState(statePath)?.procs.some(row => row.name === f.name));
    await first.reconcileGroup('wecom');
    await first.stopAll();

    const second = new FleetSupervisor({
      statePath, distDir: f.root, daemonEnv: {}, cwd: f.root,
      resolveGroup: () => ({ members: [], indeterminate: [] }),
    });
    supervisors.push(second);
    expect(second.start([])).toBe(true);
    await second.reconcileGroup('wecom');
    expect(readFleetState(statePath)?.procs.some(row => row.name === f.name)).toBe(false);
    expect(child.exitCode === null && child.signalCode === null).toBe(false);
    await second.stopAll();
  });

  it('retains a real process whose config argv has a non-canonical trailing slash', async () => {
    const f = legacyArgvFixture();
    const { child, statePath } = await realLegacyProcess(f, `${f.file}/`);
    const logs: string[] = [];
    const supervisor = new FleetSupervisor({
      statePath, distDir: f.root, daemonEnv: {}, cwd: f.root,
      resolveGroup: () => ({ members: [], indeterminate: [] }),
      log: line => logs.push(line),
    });
    supervisors.push(supervisor);
    expect(supervisor.start([])).toBe(true);
    await waitForRetirementOutcome(child, logs);
    expect(child.exitCode === null && child.signalCode === null).toBe(true);
    expect(readFleetState(statePath)?.procs.some(row => row.name === f.name && row.pid === child.pid)).toBe(true);
  });

  it('never escalates to SIGKILL when SIGTERM argv revalidation temporarily fails', async () => {
    const f = legacyArgvFixture();
    const { child, statePath } = await realLegacyProcess(f);
    let argvReads = 0;
    let termRefused = false;
    let advanceClock = false;
    const runtime: FleetProcessIdentityRuntime = {
      ...fleetProcessIdentityRuntime,
      readArgv(pid, timeoutMs) {
        argvReads += 1;
        if (argvReads === 2) {
          termRefused = true;
          return undefined;
        }
        return fleetProcessIdentityRuntime.readArgv!(pid, timeoutMs);
      },
      readIdentity(pid, recordedProcessStart, timeoutMs) {
        const identity = fleetProcessIdentityRuntime.readIdentity(pid, recordedProcessStart, timeoutMs);
        if (termRefused) advanceClock = true;
        return identity;
      },
    };
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => advanceClock
      ? realNow + LEGACY_DINGTALK_GATEWAY_KILL_TIMEOUT_MS + 1_000
      : realNow);
    const logs: string[] = [];
    const supervisor = new FleetSupervisor({
      statePath, distDir: f.root, daemonEnv: {}, cwd: f.root,
      resolveGroup: () => ({ members: [], indeterminate: [] }),
      processIdentityRuntime: runtime,
      log: line => logs.push(line),
    });
    supervisors.push(supervisor);
    expect(supervisor.start([])).toBe(true);
    await waitForRetirementOutcome(child, logs);

    expect(argvReads).toBe(2);
    expect(child.exitCode === null && child.signalCode === null).toBe(true);
    expect(logs.join('\n')).toContain('SIGTERM attestation failed');
    expect(readFleetState(statePath)?.procs.some(row => row.name === f.name && row.pid === child.pid)).toBe(true);
  });

  it('matches exact argv and fails closed for ambiguous or non-legacy evidence', () => {
    const f = legacyArgvFixture('botmux dingtalk evidence ');
    const argv = ['/usr/bin/node', '/old/checkout/dist/cli.js', 'dingtalk', '--config', f.file];
    expect(legacyDingtalkFleetArgvMatches(f.name, argv)).toBe(true);
    expect(legacyDingtalkFleetCommandEvidenceMatches(
      f.name, `/usr/bin/node /old/checkout/dist/cli.js dingtalk --config ${f.file}`, argv, 'linux',
    )).toBe(true);
    expect(legacyDingtalkFleetCommandEvidenceMatches(
      f.name, `/opt/botmux dingtalk --config "${f.file}"`, undefined, 'darwin',
    )).toBe(true);
    // Linux must not flatten raw argv and then pretend the boundaries survived.
    expect(legacyDingtalkFleetCommandEvidenceMatches(
      f.name, `/opt/botmux dingtalk --config ${f.file}`, undefined, 'linux',
    )).toBe(false);

    const other = legacyArgvFixture();
    const cases: Array<{ name: string; argv: string[] }> = [
      { name: `dingtalk-${'b'.repeat(12)}`, argv },
      { name: f.name, argv: argv.slice(0, -2) },
      { name: f.name, argv: [...argv, '--extra'] },
      { name: f.name, argv: [...argv, ''] },
      { name: f.name, argv: [...argv.slice(0, -1), other.file] },
      { name: 'botmux-plugin-dingtalk', argv },
    ];
    for (const value of cases) expect(legacyDingtalkFleetArgvMatches(value.name, value.argv)).toBe(false);

    const nonRegistryParent = join(f.root, 'c'.repeat(64));
    mkdirSync(nonRegistryParent);
    const nonRegistryFile = join(nonRegistryParent, 'config.json');
    writeFileSync(nonRegistryFile, '{not-a-fleet-connection}\n');
    const nonRegistryName = legacyNameForConfig(nonRegistryFile);
    const nonRegistryArgv = [...argv.slice(0, -1), nonRegistryFile];
    expect(legacyDingtalkFleetArgvMatches(nonRegistryName, nonRegistryArgv)).toBe(false);
    expect(legacyDingtalkFleetCommandMatches(
      nonRegistryName, `/opt/botmux dingtalk --config ${nonRegistryFile}`,
    )).toBe(false);
    for (const nonCanonical of [`${f.file}/`, `/${f.file}`]) {
      expect(legacyDingtalkFleetArgvMatches(f.name, [...argv.slice(0, -1), nonCanonical])).toBe(false);
    }

    for (const command of [
      `/opt/botmux dingtalk ${f.file}`,
      `/opt/botmux dingtalk --config ${f.file} --extra`,
      `/opt/botmux dingtalk --config /tmp/config.json`,
    ]) expect(legacyDingtalkFleetCommandMatches(f.name, command)).toBe(false);
    expect(legacyDingtalkFleetRetirementSpec({ name: f.name, appId: 'cli_unrelated' })).toBeUndefined();
    expect(legacyDingtalkFleetRetirementSpec({ name: 'botmux-plugin-dingtalk', appId: '' })).toBeUndefined();
  });
});
