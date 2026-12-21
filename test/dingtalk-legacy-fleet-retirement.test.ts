import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetSupervisor } from '../src/core/fleet-supervisor.js';
import { fleetProcessIdentityRuntime } from '../src/core/fleet-process-identity.js';
import { readFleetState, writeFleetState } from '../src/core/fleet-state-store.js';
import {
  legacyDingtalkFleetCommandMatches,
  legacyDingtalkFleetRetirementSpec,
} from '../src/core/legacy-dingtalk-fleet.js';

const children: ChildProcess[] = [];
const supervisors: FleetSupervisor[] = [];
const dirs: string[] = [];

afterEach(async () => {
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

function legacyArgvFixture() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-retirement-'));
  dirs.push(root);
  const connection = join(root, 'connections', 'a'.repeat(64));
  mkdirSync(connection, { recursive: true });
  const file = join(connection, 'config.json');
  writeFileSync(file, '{legacy}\n', { mode: 0o600 });
  const canonical = join(realpathSync(connection), 'config.json');
  const configId = createHash('sha256').update(canonical).digest('hex');
  return { root, file, name: `dingtalk-${configId.slice(0, 12)}` };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('condition not reached before timeout');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

describe('retired DingTalk fleet orphan recovery', () => {
  it('proves and retires the old external argv across two supervisor generations', async () => {
    const f = legacyArgvFixture();
    const child = spawn(process.execPath, [
      '-e',
      'process.on("SIGTERM",()=>process.exit(0));console.log("ready");setInterval(()=>{},1000)',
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

  it('fails closed for lookalike argv and non-legacy ownership rows', () => {
    const f = legacyArgvFixture();
    expect(legacyDingtalkFleetCommandMatches(
      f.name, `/usr/bin/node /old/checkout/dist/cli.js dingtalk --config ${f.file}`,
    )).toBe(true);
    expect(legacyDingtalkFleetCommandMatches(
      f.name, `/opt/botmux dingtalk --config "${f.file}"`,
    )).toBe(true);
    for (const [name, command] of [
      [`dingtalk-${'b'.repeat(12)}`, `/opt/botmux dingtalk --config ${f.file}`],
      [f.name, `/opt/botmux dingtalk ${f.file}`],
      [f.name, `/opt/botmux dingtalk --config ${f.file} --extra`],
      [f.name, `/opt/botmux dingtalk --config /tmp/config.json`],
      ['botmux-plugin-dingtalk', `/opt/botmux dingtalk --config ${f.file}`],
    ] as const) {
      expect(legacyDingtalkFleetCommandMatches(name, command)).toBe(false);
    }
    expect(legacyDingtalkFleetRetirementSpec({ name: f.name, appId: 'cli_unrelated' })).toBeUndefined();
    expect(legacyDingtalkFleetRetirementSpec({ name: 'botmux-plugin-dingtalk', appId: '' })).toBeUndefined();
  });
});
